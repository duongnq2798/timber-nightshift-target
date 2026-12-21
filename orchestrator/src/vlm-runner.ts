/**
 * Live 2-pass VLM review runner for the v4.4 `vlm_review` stage.
 *
 * Pass 1 runs the 5-view structural & visual critic (`buildVlmCriticPrompt`) on the
 * discovered GPU renders plus reference photos. Pass 2 (default on when closeup or
 * heritage views exist) audits component-by-component detail coverage against
 * `data/monuments/<monument>.detail.json`. A dry run only lists what was discovered
 * and makes zero API calls.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  buildVlmCriticPrompt,
  hasBlockingDefects,
  missingRequiredVlmViews,
  parseVlmCritiqueResponse,
} from "./vlm-critic.js";
import {
  createFireworksVlmClient,
  type VlmImageInput,
  type VlmVisionClient,
} from "./vlm-client.js";
import { discoverMonumentVlmInputs } from "./vlm-views.js";
import { NOOP_TRACER, type TraceRecorder, type VlmCritiqueResult } from "./types.js";

/** Components audited when the monument has no detail manifest. */
export const DEFAULT_AUDIT_COMPONENTS = ["pillars", "upperWalls", "roofOrnaments"] as const;

/** View labels that enable the Pass 2 component detail audit. */
const AUDIT_TRIGGER_VIEWS = new Set(["roof_gable_closeup", "front_doorway", "heritage_pbr"]);

export const VlmComponentFindingSchema = z.object({
  component: z.string().min(1),
  status: z.enum(["pass", "minor", "major", "blocker"]),
  note: z.string().default(""),
});

export type VlmComponentFinding = z.infer<typeof VlmComponentFindingSchema>;

/** Options for {@link runLiveVlmReview}. */
export interface RunLiveVlmReviewOptions {
  monument: string;
  /** Repository root used for image discovery. */
  baseDir: string;
  dryRun?: boolean;
  /** Fail when any required view is missing (live mode only). */
  strictViews?: boolean;
  /** Run the Pass 2 component audit; default true when closeup/heritage views exist. */
  includeComponentAudit?: boolean;
  /** Direct image list; skips discovery (used by unit tests and custom runs). */
  images?: VlmImageInput[];
  /** Where `vlm-report.json` is written. */
  outPath?: string;
  /** Vision client override; defaults to the live Fireworks Nexus client. */
  vlmClient?: VlmVisionClient;
  tracer?: TraceRecorder;
  /** Passed through to the default Fireworks client. */
  apiKey?: string;
  /** Passed through to the default Fireworks client for unit tests. */
  fetchImpl?: typeof fetch;
}

/** Result of one live VLM review (also the shape of `vlm-report.json`). */
export interface LiveVlmReviewResult {
  passed: boolean;
  dryRun: boolean;
  monument: string;
  model: string;
  critique?: VlmCritiqueResult;
  componentFindings: VlmComponentFinding[];
  views: string[];
  missingViews: string[];
  renders: string[];
  references: string[];
  calls: number;
  inputTokens: number;
  outputTokens: number;
  warnings: string[];
  reportPath?: string;
}

/**
 * Build the Pass 2 component-by-component detail audit prompt.
 *
 * @param monument - Monument slug being reviewed.
 * @param components - Component names to audit one by one.
 * @returns Prompt text instructing the model to answer with one strict JSON object.
 */
export function buildComponentDetailAuditPrompt(
  monument: string,
  components: readonly string[],
): string {
  const list = components.map((component) => `- ${component}`);
  return [
    `You are auditing the component detail of the Timber monument "${monument}".`,
    "You did not build the 3D model. Judge only what the images show.",
    "Compare each rendered closeup and heritage view against the reference photographs:",
    "",
    ...list,
    "",
    "For every component check whether its craft details are present and correct:",
    "carved relief panels, plaques and calligraphy, gilded friezes, roof ornaments,",
    "balustrades and railing. Report missing reliefs, clipped couplets, floating or",
    "piercing decorations, and text rendered as gibberish glyphs.",
    "Severity: pass = present and correct; minor = small polish issue; major = a clear",
    "visible omission or error; blocker = structurally broken.",
    "Do not invent findings. If a component looks right, report it as pass.",
    "",
    "Respond with ONE JSON object and nothing else (no markdown fence, no commentary):",
    "{",
    '  "componentFindings": [',
    '    { "component": string, "status": "pass" | "minor" | "major" | "blocker", ' +
      '"note": string }',
    "  ]",
    "}",
  ].join("\n");
}

function extractJsonText(rawText: string): unknown {
  const text = rawText.trim();
  if (!text) throw new Error("VLM component audit reply was empty");
  const fenced = /```(?:json)?([\s\S]*?)```/i.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  try {
    return JSON.parse(body);
  } catch {
    // Fall through to extract the outermost object or array from prose.
  }
  const objectStart = body.indexOf("{");
  const objectEnd = body.lastIndexOf("}");
  if (objectStart >= 0 && objectEnd > objectStart) {
    return JSON.parse(body.slice(objectStart, objectEnd + 1));
  }
  const arrayStart = body.indexOf("[");
  const arrayEnd = body.lastIndexOf("]");
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    return JSON.parse(body.slice(arrayStart, arrayEnd + 1));
  }
  throw new Error("VLM component audit reply did not contain valid JSON");
}

/**
 * Parse the Pass 2 component audit reply.
 *
 * @param rawText - Raw model text.
 * @returns Validated component findings.
 * @throws When the reply has no JSON, is malformed, or fails schema validation.
 */
export function parseComponentFindingsResponse(rawText: string): VlmComponentFinding[] {
  const parsed = extractJsonText(rawText);
  const source = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as Record<string, unknown>)["componentFindings"])
      ? ((parsed as Record<string, unknown>)["componentFindings"] as unknown[])
      : null;
  if (source === null) {
    throw new Error("VLM component audit reply had no componentFindings array");
  }
  const findings = z.array(VlmComponentFindingSchema).safeParse(source);
  if (!findings.success) {
    throw new Error(
      `VLM component audit findings failed validation: ${findings.error.message}`,
    );
  }
  return findings.data;
}

/**
 * Resolve the components to audit from the monument's detail manifest part ids.
 *
 * @param baseDir - Repository root.
 * @param monument - Monument slug.
 * @returns Unique part ids from `data/monuments/<monument>.detail.json`, or the
 *   default components when no manifest exists.
 */
export function auditComponentsFor(baseDir: string, monument: string): string[] {
  const manifestPath = path.join(baseDir, "data", "monuments", `${monument}.detail.json`);
  if (!existsSync(manifestPath)) return [...DEFAULT_AUDIT_COMPONENTS];
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    const items =
      typeof parsed === "object" && parsed !== null && Array.isArray((parsed as Record<string, unknown>)["items"])
        ? ((parsed as Record<string, unknown>)["items"] as Array<Record<string, unknown>>)
        : [];
    const partIds = items
      .map((item) => (typeof item["partId"] === "string" ? item["partId"] : undefined))
      .filter((partId): partId is string => partId !== undefined);
    const unique = [...new Set(partIds)];
    return unique.length > 0 ? unique : [...DEFAULT_AUDIT_COMPONENTS];
  } catch {
    return [...DEFAULT_AUDIT_COMPONENTS];
  }
}

interface ResolvedInputs {
  renders: VlmImageInput[];
  references: VlmImageInput[];
  views: string[];
  missingViews: string[];
}

function resolveInputs(options: RunLiveVlmReviewOptions): ResolvedInputs {
  const discovered =
    options.images === undefined
      ? discoverMonumentVlmInputs(options.baseDir, options.monument)
      : {
          renders: options.images.filter((image) => image.kind === "render"),
          references: options.images.filter((image) => image.kind === "reference"),
          renderedLabels: options.images
            .filter((image) => image.kind === "render")
            .map((image) => image.label),
          missingViews: [],
        };
  const views = discovered.renderedLabels;
  const missingViews =
    options.images === undefined ? discovered.missingViews : missingRequiredVlmViews(views);
  return {
    renders: discovered.renders,
    references: discovered.references,
    views,
    missingViews,
  };
}

function shouldRunComponentAudit(
  options: RunLiveVlmReviewOptions,
  views: readonly string[],
): boolean {
  if (options.includeComponentAudit === false) return false;
  return views.some((view) => AUDIT_TRIGGER_VIEWS.has(view));
}

function pass2WarningText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `Pass 2 component audit failed; keeping the Pass 1 verdict: ${message}`;
}

interface UsageTracker {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  model: string;
}

function trackUsage(tracker: UsageTracker, response: {
  model: string;
  inputTokens: number;
  outputTokens: number;
}): void {
  tracker.calls += 1;
  tracker.inputTokens += response.inputTokens;
  tracker.outputTokens += response.outputTokens;
  if (response.model !== "auto") tracker.model = response.model;
}

async function runPass1(
  monument: string,
  inputs: ResolvedInputs,
  client: VlmVisionClient,
  tracer: TraceRecorder,
  tracker: UsageTracker,
): Promise<VlmCritiqueResult> {
  const prompt = buildVlmCriticPrompt(monument, inputs.views);
  const response = await client.evaluate({
    prompt,
    images: [...inputs.renders, ...inputs.references],
  });
  trackUsage(tracker, response);
  const critique = parseVlmCritiqueResponse(response.text);
  tracer.recordMetrics({
    "vlm.score": critique.score,
    "vlm.passed_pass1": !hasBlockingDefects(critique),
  });
  return critique;
}

async function runPass2(
  options: RunLiveVlmReviewOptions,
  inputs: ResolvedInputs,
  client: VlmVisionClient,
  tracker: UsageTracker,
): Promise<{ findings: VlmComponentFinding[]; warning?: string }> {
  try {
    const components = auditComponentsFor(options.baseDir, options.monument);
    const prompt = buildComponentDetailAuditPrompt(options.monument, components);
    const response = await client.evaluate({
      prompt,
      images: [...inputs.renders, ...inputs.references],
    });
    trackUsage(tracker, response);
    return { findings: parseComponentFindingsResponse(response.text) };
  } catch (error) {
    return { findings: [], warning: pass2WarningText(error) };
  }
}

/**
 * Run the live 2-pass VLM review for one monument.
 *
 * @param options - Monument, base dir, mode flags and injections.
 * @returns The review result; `passed` is false on blocking defects or, with
 *   `strictViews`, on missing required views. Throws when a live run finds no renders.
 */
export async function runLiveVlmReview(
  options: RunLiveVlmReviewOptions,
): Promise<LiveVlmReviewResult> {
  const tracer = options.tracer ?? NOOP_TRACER;
  const inputs = resolveInputs(options);
  const warnings: string[] = [];

  if (options.dryRun === true) {
    return {
      passed: true,
      dryRun: true,
      monument: options.monument,
      model: "dry-run",
      componentFindings: [],
      views: inputs.views,
      missingViews: inputs.missingViews,
      renders: inputs.renders.map((image) => image.path),
      references: inputs.references.map((image) => image.path),
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      warnings,
    };
  }

  if (inputs.renders.length === 0) {
    throw new Error(
      `No rendered GPU views found for "${options.monument}" under ${options.baseDir}; ` +
        "run make verify/all or point --images at real renders before the live VLM review.",
    );
  }

  const client =
    options.vlmClient ??
    createFireworksVlmClient({
      ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      tracer,
    });
  const tracker: UsageTracker = { calls: 0, inputTokens: 0, outputTokens: 0, model: "auto" };

  const critique = await runPass1(options.monument, inputs, client, tracer, tracker);
  let componentFindings: VlmComponentFinding[] = [];
  if (shouldRunComponentAudit(options, inputs.views)) {
    const pass2 = await runPass2(options, inputs, client, tracker);
    componentFindings = pass2.findings;
    if (pass2.warning !== undefined) warnings.push(pass2.warning);
  }

  const strictFailure = options.strictViews === true && inputs.missingViews.length > 0;
  const passed = strictFailure ? false : !hasBlockingDefects(critique);
  const result: LiveVlmReviewResult = {
    passed,
    dryRun: false,
    monument: options.monument,
    model: tracker.model,
    critique,
    componentFindings,
    views: inputs.views,
    missingViews: inputs.missingViews,
    renders: inputs.renders.map((image) => image.path),
    references: inputs.references.map((image) => image.path),
    calls: tracker.calls,
    inputTokens: tracker.inputTokens,
    outputTokens: tracker.outputTokens,
    warnings,
  };
  tracer.recordMetrics({
    "vlm.passed": passed,
    "vlm.calls": tracker.calls,
    "vlm.input_tokens": tracker.inputTokens,
    "vlm.output_tokens": tracker.outputTokens,
  });
  if (options.outPath !== undefined) {
    const reportPath = path.resolve(options.outPath);
    mkdirSync(path.dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(result, null, 2)}\n`);
    return { ...result, reportPath };
  }
  return result;
}
