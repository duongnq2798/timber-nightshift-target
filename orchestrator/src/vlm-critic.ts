/**
 * Clean-context VLM Critic.
 *
 * The critic runs in a separate context from the generator: it sees only the monument name,
 * the rendered GPU views and the reference photos, and returns strict JSON validated by
 * VlmCritiqueResultSchema. The critique loop is hard-capped at maxVlmRounds (default 3)
 * and stops early as soon as no blocker or major defect remains.
 */
import { NOOP_TRACER } from "./types";
import { VlmCritiqueResultSchema } from "./types";
import type { TraceRecorder, VlmCritiqueResult } from "./types";

export const DEFAULT_MAX_VLM_ROUNDS = 3;

/**
 * The five GPU views every VLM Critic round must render. Each view guards a real
 * production defect: blocked doorway, open gable / piercing beams, ghost or clipped
 * shadow, wrong heritage material, and UI clutter.
 */
export const REQUIRED_VLM_VIEWS = [
  "hero_3_4",
  "front_doorway",
  "roof_gable_closeup",
  "topdown_shadow",
  "heritage_pbr",
] as const;

export type RequiredVlmView = (typeof REQUIRED_VLM_VIEWS)[number];

/**
 * Return the required views that are missing from the rendered view labels.
 *
 * Labels are matched after trimming and lowercasing, so `" Hero_3_4 "` counts as
 * `hero_3_4`.
 *
 * @param viewLabels - Labels of the views actually rendered.
 * @returns Missing required view names, in {@link REQUIRED_VLM_VIEWS} order; empty when
 *   every view is present.
 */
export function missingRequiredVlmViews(viewLabels: readonly string[]): string[] {
  const present = new Set(viewLabels.map((label) => label.trim().toLowerCase()));
  return REQUIRED_VLM_VIEWS.filter((view) => !present.has(view));
}

const VLM_DEFECT_CHECKLIST = [
  "Mandatory checklist — report a defect for every item that fails:",
  "1. Doorway / walkway clearance (front_doorway): no pillar, wall or prop blocks the " +
    "stairs or the entrance.",
  "2. Roof gable closure & beam junctions (roof_gable_closeup): no see-through hollow " +
    "gable and no beam piercing the plaster.",
  "3. Top-down shadow hygiene (topdown_shadow): exactly one unclipped physical shadow, " +
    "zero ghost shadows from another monument, and the shadow is not cut by the shadow " +
    "frustum edge.",
  "4. Heritage PBR fidelity (heritage_pbr): color, wood grain and tile tone match the " +
    "reference photo, and carved ornaments sit flush on the roof.",
  "5. Clean museum UI: no dev badges, no extra switcher tabs, no marketing or AI " +
    "explainer cards.",
];

export interface VlmRenderOutput {
  viewLabels: string[];
  artifacts?: string[];
}

export interface VlmEvaluateInput {
  prompt: string;
  round: number;
  render: VlmRenderOutput;
}

export interface VlmCritiqueLoopOptions {
  runId: string;
  monument: string;
  maxVlmRounds?: number;
  tracer?: TraceRecorder;
  render: (round: number) => Promise<VlmRenderOutput>;
  evaluate: (input: VlmEvaluateInput) => Promise<string>;
  applyFix: (critique: VlmCritiqueResult, round: number) => Promise<void>;
}

export interface VlmRoundRecord {
  round: number;
  viewLabels: string[];
  critique?: VlmCritiqueResult;
  blockingDefects: number;
  fixApplied: boolean;
  error?: string;
}

export interface VlmCritiqueLoopResult {
  passed: boolean;
  rounds: number;
  stopReason: "passed" | "max_rounds" | "no_rounds";
  critique?: VlmCritiqueResult;
  history: VlmRoundRecord[];
}

/**
 * Build the clean-context prompt for the independent VLM Critic.
 *
 * @param monument - Monument slug being reviewed.
 * @param viewLabels - Labels of the rendered views supplied with the prompt.
 * @returns Prompt text instructing the critic to answer with one strict JSON object.
 */
export function buildVlmCriticPrompt(monument: string, viewLabels: string[]): string {
  const views =
    viewLabels.length > 0
      ? viewLabels.map((label) => `- ${label}`)
      : ["- (no views supplied)"];
  return [
    `You are an independent VLM Critic for the Timber monument "${monument}".`,
    "You did not build the 3D model and have no access to the generator's reasoning or code.",
    "Judge only what the rendered images show against the reference photographs.",
    "For each view below you receive a GPU render next to the matching reference photo:",
    ...views,
    "",
    "Required views: " + REQUIRED_VLM_VIEWS.join(", ") + ".",
    ...VLM_DEFECT_CHECKLIST,
    "",
    "Report defects only when they are visible in the renders: wrong proportions, missing or",
    "floating parts, broken contacts, wrong materials or colors, wrong silhouette.",
    "Severity: blocker = the monument is unrecognizable or structurally broken; major = a",
    "clear visible error a reviewer would reject; minor = a small polish issue.",
    "Do not invent defects to fill the list. If the renders match the reference, pass = true.",
    "",
    "Respond with ONE JSON object and nothing else (no markdown fence, no commentary):",
    "{",
    '  "pass": boolean,',
    '  "score": number between 0 and 10,',
    '  "summary": string,',
    '  "defects": [',
    '    { "part": string, "severity": "blocker" | "major" | "minor", ' +
      '"issue": string, "fix": string }',
    "  ]",
    "}",
  ].join("\n");
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function preview(text: string, limit = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`;
}

function extractJsonObject(rawText: string): string | null {
  const text = rawText.trim();
  if (!text) return null;
  const fenced = /```(?:json)?([\s\S]*?)```/i.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  return body.slice(start, end + 1);
}

/**
 * Parse and validate the raw VLM Critic response.
 *
 * Accepts a bare JSON object, a markdown ```json fence, or a JSON object surrounded by
 * prose, then validates it with VlmCritiqueResultSchema.
 *
 * @param rawText - Raw text returned by the VLM.
 * @returns The validated critique.
 * @throws Error when no JSON object is found, JSON is malformed, or schema validation fails.
 */
export function parseVlmCritiqueResponse(rawText: string): VlmCritiqueResult {
  const candidate = extractJsonObject(rawText);
  if (!candidate) {
    throw new Error(`VLM critic response did not contain a JSON object: ${preview(rawText)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (err) {
    throw new Error(
      `VLM critic response is not valid JSON (${messageOf(err)}): ${preview(rawText)}`,
    );
  }
  const result = VlmCritiqueResultSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `VLM critic response failed VlmCritiqueResultSchema: ${result.error.message}`,
    );
  }
  return result.data;
}

function blockingDefectCount(critique: VlmCritiqueResult): number {
  return critique.defects.filter(
    (defect) => defect.severity === "blocker" || defect.severity === "major",
  ).length;
}

/**
 * Decide whether a critique blocks acceptance.
 *
 * @param critique - Validated critique.
 * @returns True when the critic did not pass or reported any blocker/major defect.
 */
export function hasBlockingDefects(critique: VlmCritiqueResult): boolean {
  return !critique.pass || blockingDefectCount(critique) > 0;
}

async function applyFixStep(
  options: VlmCritiqueLoopOptions,
  tracer: TraceRecorder,
  critique: VlmCritiqueResult,
  round: number,
): Promise<void> {
  await tracer.withToolSpan(
    "vlm.apply_fix",
    { round, "vlm.blocking_defects": blockingDefectCount(critique) },
    async () => {
      await options.applyFix(critique, round);
      return { result: true, passed: true };
    },
  );
}

async function runRound(
  options: VlmCritiqueLoopOptions,
  tracer: TraceRecorder,
  round: number,
  allowFix: boolean,
): Promise<VlmRoundRecord> {
  const record: VlmRoundRecord = {
    round,
    viewLabels: [],
    blockingDefects: 0,
    fixApplied: false,
  };
  try {
    const rendered = await tracer.withToolSpan("vlm.render", { round }, async () => {
      const result = await options.render(round);
      return { result, passed: true, outputText: result.viewLabels.join(", ") };
    });
    record.viewLabels = rendered.viewLabels;
    const prompt = buildVlmCriticPrompt(options.monument, rendered.viewLabels);
    const rawText = await tracer.withToolSpan("vlm.evaluate", { round }, async () => {
      const text = await options.evaluate({ prompt, round, render: rendered });
      return { result: text, passed: true };
    });
    const critique = parseVlmCritiqueResponse(rawText);
    record.critique = critique;
    record.blockingDefects = blockingDefectCount(critique);
    if (allowFix && hasBlockingDefects(critique)) {
      await applyFixStep(options, tracer, critique, round);
      record.fixApplied = true;
    }
    return record;
  } catch (err) {
    tracer.captureError(err, { operation: "vlm_critic.round", round });
    record.error = messageOf(err);
    return record;
  }
}

async function runRounds(
  options: VlmCritiqueLoopOptions,
  tracer: TraceRecorder,
  maxRounds: number,
): Promise<VlmCritiqueLoopResult> {
  const history: VlmRoundRecord[] = [];
  if (maxRounds === 0) {
    tracer.recordMetrics({ "vlm.rounds": 0, "vlm.passed": false });
    return { passed: false, rounds: 0, stopReason: "no_rounds", history };
  }
  let lastCritique: VlmCritiqueResult | undefined;
  for (let round = 1; round <= maxRounds; round += 1) {
    const record = await runRound(options, tracer, round, round < maxRounds);
    history.push(record);
    if (record.critique) lastCritique = record.critique;
    if (record.critique && !hasBlockingDefects(record.critique)) {
      tracer.recordMetrics({
        "vlm.rounds": round,
        "vlm.passed": true,
        "vlm.score": record.critique.score,
      });
      return {
        passed: true,
        rounds: round,
        stopReason: "passed",
        critique: record.critique,
        history,
      };
    }
  }
  tracer.recordMetrics({ "vlm.rounds": maxRounds, "vlm.passed": false });
  return {
    passed: false,
    rounds: maxRounds,
    stopReason: "max_rounds",
    critique: lastCritique,
    history,
  };
}

/**
 * Run the bounded VLM critique loop: render -> evaluate -> applyFix.
 *
 * @param options - Loop wiring: render, evaluate and applyFix adapters, plus optional
 *   maxVlmRounds (default 3) and tracer (default NOOP_TRACER).
 * @returns The loop result; stops early once no blocking defect remains.
 */
export async function runVlmCritiqueLoop(
  options: VlmCritiqueLoopOptions,
): Promise<VlmCritiqueLoopResult> {
  const tracer = options.tracer ?? NOOP_TRACER;
  const maxRounds = Math.max(
    0,
    Math.floor(options.maxVlmRounds ?? DEFAULT_MAX_VLM_ROUNDS),
  );
  return tracer.withStageSpan(
    "vlm_review",
    { "vlm.max_rounds": maxRounds, "vlm.monument": options.monument },
    () => runRounds(options, tracer, maxRounds),
  );
}
