/**
 * Default stage executors: each stage runs the matching root `make` target inside the run
 * sandbox. A dry run calls no paid API and changes no tracked output: every stage reports the
 * target it would run, except `sculpts` and `detail`, whose plans come from the free
 * `make sculpts/dry-run` and `make monument/detail/dry-run` targets.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile, symlink } from "node:fs/promises";
import path from "node:path";
import { formatLintFeedback } from "./feedback.js";
import { defectsFromCoverageRecords, type CadRebuildPartDefect } from "./escalation.js";
import { findBaseGeometryBlockers } from "./detail/audit.js";
import { ComponentAuditRecordSchema } from "./detail/checklist.js";
import { runSilhouetteGate } from "./silhouette/gate.js";
import {
  ESTIMATED_MESHY_CREDITS_PER_SCULPT,
  type DetailPlanSummary,
  type MeshyPlanSummary,
  type StageContext,
  type StageExecutor,
  type StageExecutors,
  type StageResult,
} from "./runner.js";
import { scrubString } from "./scrub.js";
import { LintReportSummarySchema, type StageName } from "./types.js";

/** Outcome of one `make` invocation. */
export interface MakeResult {
  exitCode: number;
  output: string;
}

/** Runs `make <target> MONUMENT=<monument>` in `cwd`. Injected in tests. */
export type MakeRunner = (target: string, cwd: string, monument: string) => Promise<MakeResult>;

type MakeStage = StageName;

/** Root `make` target each stage runs outside a dry run. */
export const STAGE_MAKE_TARGETS: Readonly<Record<MakeStage, string>> = {
  research: "monument/research",
  init: "monument/init",
  extract: "data/collect",
  cad: "model/build",
  silhouette_gate: "monument/silhouette-gate",
  texture: "texture/build",
  sculpts: "sculpts/generate",
  detail: "monument/detail",
  vlm_review: "monument/vlm-review",
  verify: "verify/all",
};

/** Free target that prints the Meshy sculpt plan without calling the API. */
export const SCULPTS_DRY_RUN_TARGET = "sculpts/dry-run";

/** Free target that prints the Stage 6.5 Nano Banana 3 plan without calling the API. */
export const DETAIL_DRY_RUN_TARGET = "monument/detail/dry-run";

/** Free target that lists the VLM review images without calling Fireworks. */
export const VLM_REVIEW_DRY_RUN_TARGET = "monument/vlm-review/dry-run";

/** Dry-run plan reported by the vlm_review stage executor. */
export interface VlmPlanSummary {
  renders: number;
  references: number;
  missingViews: number;
  detail?: string;
}

const OUTPUT_TAIL_CHARS = 2000;
const PACKAGE_DIRS = [".", "source-scraper", "model-builder", "texture-pipeline", "orchestrator"];
const SCULPT_SUMMARY_PATTERN = /Summary:\s*(\d+) sculpt\(s\),\s*(\d+) to generate/;
const DETAIL_PLAN_PATTERN = /plannedCalls=(\d+)(?!\d).*?estimatedCostUsd=\$(\d+(?:\.\d+)?)/;
const VLM_PLAN_PATTERN = /renders=(\d+)\s+references=(\d+)\s+missingViews=(\d+)/;

/**
 * Build the default executor for every stage.
 *
 * @param runMake - `make` runner; defaults to spawning the real `make`.
 * @returns One executor per stage.
 */
export function createDefaultExecutors(runMake: MakeRunner = spawnMake): StageExecutors {
  return {
    research: makeStage("research", runMake),
    init: makeStage("init", runMake),
    extract: makeStage("extract", runMake),
    cad: cadStage(runMake),
    silhouette_gate: silhouetteGateStage(),
    texture: makeStage("texture", runMake),
    sculpts: sculptsStage(runMake),
    detail: detailStage(runMake),
    vlm_review: vlmReviewStage(runMake),
    verify: makeStage("verify", runMake),
  };
}

/**
 * Parse the plan printed by `make sculpts/dry-run`.
 *
 * @param output - Combined stdout/stderr of the dry run.
 * @returns The Meshy plan, or null when the summary line is missing.
 */
export function parseSculptPlan(output: string): MeshyPlanSummary | null {
  const match = SCULPT_SUMMARY_PATTERN.exec(output);
  if (match === null) return null;
  const total = Number.parseInt(match[1] as string, 10);
  const toGenerate = Number.parseInt(match[2] as string, 10);
  return {
    needsMeshy: toGenerate > 0,
    toGenerate,
    estimatedCredits: toGenerate * ESTIMATED_MESHY_CREDITS_PER_SCULPT,
    detail: `${total} sculpt(s), ${toGenerate} to generate`,
  };
}

/**
 * Parse the plan printed by `make monument/detail/dry-run`.
 *
 * @param output - Combined stdout/stderr of the dry run.
 * @returns The Nano Banana 3 plan, or null when the plan line is missing.
 */
export function parseDetailPlan(output: string): DetailPlanSummary | null {
  const match = DETAIL_PLAN_PATTERN.exec(output);
  if (match === null) return null;
  const plannedCalls = Number.parseInt(match[1] as string, 10);
  const estimatedCostUsd = Number.parseFloat(match[2] as string);
  return {
    needsNanoBanana: plannedCalls > 0,
    plannedCalls,
    estimatedCostUsd,
    detail: `${plannedCalls} call(s), estimated $${estimatedCostUsd.toFixed(2)}`,
  };
}

/**
 * Parse the plan printed by `make monument/vlm-review/dry-run`.
 *
 * @param output - Combined stdout/stderr of the dry run.
 * @returns The discovered image counts, or null when the plan line is missing.
 */
export function parseVlmPlan(output: string): VlmPlanSummary | null {
  const match = VLM_PLAN_PATTERN.exec(output);
  if (match === null) return null;
  const renders = Number.parseInt(match[1] as string, 10);
  const references = Number.parseInt(match[2] as string, 10);
  const missingViews = Number.parseInt(match[3] as string, 10);
  return {
    renders,
    references,
    missingViews,
    detail: `${renders} render(s), ${references} reference(s), ${missingViews} missing view(s)`,
  };
}

function makeStage(stage: MakeStage, runMake: MakeRunner): StageExecutor {
  const target = STAGE_MAKE_TARGETS[stage];
  return async (ctx) => {
    if (ctx.dryRun) return dryRunResult(target, ctx.monument);
    const result = await runTarget(ctx, target, runMake);
    if (result.exitCode !== 0) return makeFailure(target, result, tail(result.output));
    return { status: "passed", summary: `make ${target} passed` };
  };
}

function cadStage(runMake: MakeRunner): StageExecutor {
  const target = STAGE_MAKE_TARGETS.cad;
  return async (ctx) => {
    if (ctx.dryRun) return dryRunResult(target, ctx.monument);
    const result = await runTarget(ctx, target, runMake);
    const reportPath = lintReportPath(ctx);
    if (result.exitCode !== 0) {
      const feedback = await readLintFeedback(reportPath, result.output);
      return makeFailure(target, result, feedback ?? tail(result.output));
    }
    return { status: "passed", summary: `make ${target} passed`, artifacts: [reportPath] };
  };
}

function sculptsStage(runMake: MakeRunner): StageExecutor {
  return async (ctx) => {
    const plan = await planSculpts(ctx, runMake);
    if (ctx.dryRun || plan.needsMeshy !== true) {
      return { status: "passed", summary: `Meshy plan: ${plan.detail}`, meshy: plan };
    }
    const target = STAGE_MAKE_TARGETS.sculpts;
    const result = await runTarget(ctx, target, runMake);
    if (result.exitCode !== 0) return makeFailure(target, result, tail(result.output));
    return {
      status: "passed",
      summary: `make ${target} passed (${plan.detail})`,
      meshy: plan,
      metrics: { meshyCreditsSpent: plan.estimatedCredits ?? 0 },
    };
  };
}

function detailStage(runMake: MakeRunner): StageExecutor {
  return async (ctx) => {
    const manifestPath = path.join(
      ctx.sandbox.path,
      "data",
      "monuments",
      `${ctx.monument}.detail.json`,
    );
    if (!existsSync(manifestPath)) {
      return {
        status: "skipped",
        summary: `No detail manifest for ${ctx.monument}; skipping Stage 6.5`,
      };
    }
    const defects = detailGate6Defects(manifestPath);
    if (defects.length > 0) {
      return {
        status: "failed",
        error:
          `D6_no_base_geometry_blocker: ${defects.length} part(s) need a Stage 3 CAD rebuild ` +
          `(${defects.map((defect) => defect.partId).join(", ")}); Stage 6.5 spent 0 Nano Banana calls`,
        defects,
      };
    }
    const plan = await planDetail(ctx, runMake);
    if (ctx.dryRun || plan.plannedCalls === 0) {
      return { status: "passed", summary: `Detail plan: ${plan.detail}`, detail: plan };
    }
    const target = STAGE_MAKE_TARGETS.detail;
    const result = await runTarget(ctx, target, runMake);
    if (result.exitCode !== 0) return makeFailure(target, result, tail(result.output));
    return {
      status: "passed",
      summary: `make ${target} passed (${plan.detail})`,
      detail: plan,
      metrics: {
        nanoBananaCalls: plan.plannedCalls,
        detailCostUsd: plan.estimatedCostUsd ?? 0,
      },
    };
  };
}

/**
 * Gate D6 precheck: base-geometry blockers parsed straight from the sandbox's
 * detail manifest, so the pipeline fails before any paid call is planned.
 */
function detailGate6Defects(manifestPath: string): CadRebuildPartDefect[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return [];
  }
  const coverage =
    typeof parsed === "object" && parsed !== null
      ? (parsed as { componentCoverage?: unknown }).componentCoverage
      : undefined;
  if (!Array.isArray(coverage)) return [];
  const records = coverage.flatMap((item) => {
    const result = ComponentAuditRecordSchema.safeParse(item);
    return result.success ? [result.data] : [];
  });
  const blocked = findBaseGeometryBlockers(records);
  return defectsFromCoverageRecords(blocked);
}

/**
 * Stage 3.5 silhouette gate: in-process, deterministic and free ($0). Skips
 * in a dry run and when no exported CAD parts exist; a `fail` verdict fails
 * the stage with structured defects for the escalation router.
 */
function silhouetteGateStage(): StageExecutor {
  return async (ctx) => {
    if (ctx.dryRun) {
      return {
        status: "skipped",
        summary: `Dry run: would run the Stage 3.5 silhouette gate for ${ctx.monument}`,
      };
    }
    const partsDir = path.join(
      ctx.sandbox.path,
      "model-builder",
      "out",
      ctx.monument,
      "parts",
    );
    if (!existsSync(partsDir)) {
      return {
        status: "skipped",
        summary: `No exported CAD parts for ${ctx.monument}; skipping Stage 3.5`,
      };
    }
    try {
      const report = await runSilhouetteGate({
        monument: ctx.monument,
        repoRoot: ctx.sandbox.path,
        partsDir,
        overlayDir: path.join(
          ctx.sandbox.path,
          "model-builder",
          "out",
          ctx.monument,
          "silhouette",
        ),
      });
      if (report.verdict === "fail") {
        return {
          status: "failed",
          error:
            `Silhouette gate failed: ${report.defects
              .map((defect) => `${defect.partId}:${defect.kind}`)
              .join(", ")}`,
          defects: report.defects,
        };
      }
      const suffix = report.poses.length > 0
        ? `, IoU ${Math.min(...report.poses.map((pose) => pose.iouGlobal)).toFixed(3)}`
        : ", no reference mask";
      return {
        status: "passed",
        summary:
          `Stage 3.5 silhouette gate ${report.verdict} (${report.durationMs} ms, ` +
          `$${report.costUsd.toFixed(2)}${suffix})`,
      };
    } catch (error) {
      return {
        status: "failed",
        error: `silhouette gate crashed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };
}

function vlmReviewStage(runMake: MakeRunner): StageExecutor {
  return async (ctx) => {
    if (ctx.dryRun) {
      const result = await runTarget(ctx, VLM_REVIEW_DRY_RUN_TARGET, runMake);
      if (result.exitCode !== 0) {
        return makeFailure(VLM_REVIEW_DRY_RUN_TARGET, result, tail(result.output));
      }
      const plan = parseVlmPlan(result.output);
      if (plan === null) {
        throw new Error(
          `make ${VLM_REVIEW_DRY_RUN_TARGET} printed no "renders=" line, so the VLM review plan ` +
            `is unknown.\n${tail(result.output)}`,
        );
      }
      return {
        status: "passed",
        summary: `VLM dry-run: ${plan.renders} render(s), ${plan.references} reference(s), ` +
          `${plan.missingViews} missing view(s), 0 API calls`,
      };
    }
    const target = STAGE_MAKE_TARGETS.vlm_review;
    const result = await runTarget(ctx, target, runMake);
    if (result.exitCode !== 0) return makeFailure(target, result, tail(result.output));
    return {
      status: "passed",
      summary: `make ${target} passed`,
      metrics: { vlmRounds: 1 },
    };
  };
}

async function planSculpts(ctx: StageContext, runMake: MakeRunner): Promise<MeshyPlanSummary> {
  const result = await runTarget(ctx, SCULPTS_DRY_RUN_TARGET, runMake);
  if (result.exitCode !== 0) {
    throw new Error(
      `make ${SCULPTS_DRY_RUN_TARGET} failed (exit ${result.exitCode})\n${tail(result.output)}`,
    );
  }
  const plan = parseSculptPlan(result.output);
  if (plan === null) {
    throw new Error(
      `make ${SCULPTS_DRY_RUN_TARGET} printed no "Summary:" line, so the Meshy plan is unknown.\n` +
        tail(result.output),
    );
  }
  return plan;
}

async function planDetail(ctx: StageContext, runMake: MakeRunner): Promise<DetailPlanSummary> {
  const result = await runTarget(ctx, DETAIL_DRY_RUN_TARGET, runMake);
  if (result.exitCode !== 0) {
    throw new Error(
      `make ${DETAIL_DRY_RUN_TARGET} failed (exit ${result.exitCode})\n${tail(result.output)}`,
    );
  }
  const plan = parseDetailPlan(result.output);
  if (plan === null) {
    throw new Error(
      `make ${DETAIL_DRY_RUN_TARGET} printed no "plannedCalls=" line, so the detail plan is unknown.\n` +
        tail(result.output),
    );
  }
  return plan;
}

async function runTarget(
  ctx: StageContext,
  target: string,
  runMake: MakeRunner,
): Promise<MakeResult> {
  await linkDependencies(ctx.sandbox.path, ctx.sandbox.sourceRoot);
  return ctx.tracer.withToolSpan("make", { target, monument: ctx.monument }, async () => {
    const result = await runMake(target, ctx.sandbox.path, ctx.monument);
    return {
      result,
      outputText: tail(result.output),
      isError: result.exitCode !== 0,
      passed: result.exitCode === 0,
    };
  });
}

/**
 * Link each package's `node_modules` from the source tree into the sandbox: a copy-mode
 * sandbox skips them, and `make` targets need them for `npx tsx` and npm scripts.
 */
async function linkDependencies(sandboxPath: string, sourceRoot: string): Promise<void> {
  if (path.resolve(sandboxPath) === path.resolve(sourceRoot)) return;
  for (const dir of PACKAGE_DIRS) {
    const source = path.join(sourceRoot, dir, "node_modules");
    const target = path.join(sandboxPath, dir, "node_modules");
    if (!existsSync(source) || existsSync(target) || !existsSync(path.dirname(target))) continue;
    await symlink(source, target, "dir");
  }
}

function lintReportPath(ctx: StageContext): string {
  return path.join(ctx.sandbox.path, "model-builder", "out", ctx.monument, "lint-report.json");
}

async function readLintFeedback(reportPath: string, rawOutput: string): Promise<string | null> {
  if (!existsSync(reportPath)) return null;
  let report: unknown;
  try {
    report = JSON.parse(await readFile(reportPath, "utf8"));
  } catch {
    return null;
  }
  const parsed = LintReportSummarySchema.safeParse(report);
  if (!parsed.success) return null;
  return formatLintFeedback(parsed.data, "v3_anchored", tail(rawOutput));
}

function dryRunResult(target: string, monument: string): StageResult {
  return { status: "skipped", summary: `Dry run: would run make ${target} MONUMENT=${monument}` };
}

function makeFailure(target: string, result: MakeResult, detail: string): StageResult {
  return { status: "failed", error: `make ${target} failed (exit ${result.exitCode})\n${detail}` };
}

function tail(output: string): string {
  const scrubbed = scrubString(output);
  return scrubbed.length <= OUTPUT_TAIL_CHARS ? scrubbed : scrubbed.slice(-OUTPUT_TAIL_CHARS);
}

function spawnMake(target: string, cwd: string, monument: string): Promise<MakeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("make", [target, `MONUMENT=${monument}`], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: string[] = [];
    const collect = (chunk: Buffer): void => {
      chunks.push(chunk.toString("utf8"));
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", (error) => {
      reject(new Error(`Could not start "make ${target}" in ${cwd}: ${error.message}`));
    });
    child.on("close", (code) => {
      resolve({ exitCode: code ?? 1, output: chunks.join("") });
    });
  });
}
