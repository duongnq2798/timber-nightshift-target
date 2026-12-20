/**
 * Clean-context LLM-as-a-Judge for the Timber v3.1 Stage 0 research pipeline.
 *
 * Follows the DeepResearch Bench FACT (citation verification) and RACE (report quality)
 * pattern: the judge sees only the extracted claims, the source excerpts and the
 * contradictions, never the extraction agent's context, and is instructed to verify
 * strictly against the supplied excerpts instead of its own memory.
 */
import { z } from "zod";
import { NOOP_TRACER } from "../types";
import type { TraceRecorder } from "../types";
import { completeJsonWithRetry } from "./planner";
import type { Contradiction, ExtractedClaim, ResearchLlmClient } from "./types";

export const JUDGE_VERDICTS = [
  "SUPPORTED",
  "PARTIAL",
  "UNSUPPORTED",
  "CONTRADICTED",
] as const;

export type JudgeVerdict = (typeof JUDGE_VERDICTS)[number];

export const JudgeVerdictSchema = z.enum(JUDGE_VERDICTS);

export const RaceScoresSchema = z.object({
  completeness: z.number().min(0).max(10),
  honestyOnUncertainty: z.number().min(0).max(10),
  contradictionTransparency: z.number().min(0).max(10),
  architecturalActionability: z.number().min(0).max(10),
});

export type RaceScores = z.infer<typeof RaceScoresSchema>;

export interface SourceExcerpt {
  sourceId: string;
  url?: string;
  title?: string;
  text: string;
}

export interface ClaimJudgement {
  claimId: string;
  verdict: JudgeVerdict;
  reason: string;
}

export interface JudgeInput {
  monument: string;
  claims: ExtractedClaim[];
  sourceExcerpts: SourceExcerpt[];
  contradictions: Contradiction[];
}

export interface JudgeResult {
  claimJudgements: ClaimJudgement[];
  citationPrecision: number;
  supportedCount: number;
  evaluatedCount: number;
  race: RaceScores;
  raceScore: number;
  summary: string;
  recommendations: string[];
  warnings: string[];
}

const MAX_EXCERPT_CHARS = 8000;
const JUDGE_MAX_TOKENS = 16384;
const PRECISION_ROUNDING = 10_000;

export const JUDGE_SYSTEM_PROMPT = [
  "You are a clean-context research judge for the Timber heritage research pipeline.",
  "Verify every claim ONLY against the source excerpts supplied in the user message.",
  "Never use your own memory or outside knowledge of the monument: when the excerpt does",
  "not support a claim, return UNSUPPORTED even if you believe the claim is true.",
  "Return strict JSON only, with no prose and no markdown fences.",
].join(" ");

const RawClaimJudgementSchema = z.object({
  claimId: z.string().min(1),
  verdict: z.string().min(1),
  reason: z.string().default(""),
});

const RawJudgeResponseSchema = z.object({
  claimJudgements: z.array(RawClaimJudgementSchema),
  race: RaceScoresSchema,
  summary: z.string().default(""),
  recommendations: z.array(z.string()).default([]),
});

type RawJudgeResponse = z.infer<typeof RawJudgeResponseSchema>;

/**
 * Build the clean-context judge prompt for one research bundle.
 *
 * Only `sourced` claims are listed for verification; estimated, disputed and unknown
 * claims stay out of the FACT check.
 *
 * @param claims - All extracted claims; only sourced ones are included.
 * @param sourceExcerpts - Snapshot texts keyed by source id.
 * @param contradictions - Contradictions the extractor flagged.
 * @param monument - Monument name or slug under evaluation.
 * @returns The full user prompt sent to the judge model.
 */
export function buildJudgePrompt(
  claims: ExtractedClaim[],
  sourceExcerpts: SourceExcerpt[],
  contradictions: Contradiction[],
  monument: string,
): string {
  const sourcedClaims = claims.filter((claim) => claim.status === "sourced");
  const sections = [
    `Monument: ${monument}`,
    INSTRUCTIONS_BLOCK,
    ["## Sourced claims", formatClaims(sourcedClaims)].join("\n"),
    ["## Source excerpts", formatExcerpts(sourceExcerpts)].join("\n"),
    ["## Contradictions flagged by the extractor", formatContradictions(contradictions)].join(
      "\n",
    ),
    OUTPUT_SCHEMA_BLOCK,
  ];
  return sections.join("\n\n");
}

const INSTRUCTIONS_BLOCK = [
  "## Task",
  "For EVERY sourced claim below, verify it strictly against the cited source excerpt:",
  "- SUPPORTED: the excerpt states the claim's value or statement directly.",
  "- PARTIAL: the excerpt supports only part of the claim or a nearby value.",
  "- UNSUPPORTED: the excerpt contains no evidence for the claim.",
  "- CONTRADICTED: the excerpt states a conflicting value or statement.",
  "",
  "Then score the research report quality on RACE, each dimension 0..10:",
  "- completeness: critical architectural parameters covered.",
  "- honestyOnUncertainty: estimated/unknown values marked honestly instead of invented.",
  "- contradictionTransparency: conflicting sources surfaced with a resolution.",
  "- architecturalActionability: numbers usable directly for 3D modelling.",
].join("\n");

const OUTPUT_SCHEMA_BLOCK = [
  "## Output JSON",
  '{"claimJudgements":[{"claimId":"F01","verdict":"SUPPORTED","reason":"short"}],',
  '"race":{"completeness":0,"honestyOnUncertainty":0,',
  '"contradictionTransparency":0,"architecturalActionability":0},',
  '"summary":"one paragraph","recommendations":["actionable item"]}',
].join("");

function formatClaims(claims: ExtractedClaim[]): string {
  if (claims.length === 0) {
    return "(none)";
  }
  return claims.map(formatClaim).join("\n");
}

function formatClaim(claim: ExtractedClaim): string {
  const parts = [`- [${claim.id}]`];
  if (claim.paramKey) {
    parts.push(`param=${claim.paramKey}`);
  }
  if (claim.value !== undefined) {
    const unit = claim.unit ? ` ${claim.unit}` : "";
    parts.push(`value=${claim.value}${unit}`);
  }
  if (claim.sourceId) {
    parts.push(`source=${claim.sourceId}`);
  }
  parts.push(`vi="${claim.statementVi}"`);
  parts.push(`en="${claim.statementEn}"`);
  if (claim.exactQuote) {
    parts.push(`quote="${claim.exactQuote}"`);
  }
  return parts.join(" ");
}

function formatExcerpts(excerpts: SourceExcerpt[]): string {
  if (excerpts.length === 0) {
    return "(none)";
  }
  return excerpts.map(formatExcerpt).join("\n\n");
}

function formatExcerpt(excerpt: SourceExcerpt): string {
  const headerParts = [`### source=${excerpt.sourceId}`];
  if (excerpt.url) {
    headerParts.push(`url=${excerpt.url}`);
  }
  if (excerpt.title) {
    headerParts.push(`title=${excerpt.title}`);
  }
  const text = excerpt.text.trim();
  const body =
    text.length === 0
      ? "(no excerpt available)"
      : text.length <= MAX_EXCERPT_CHARS
        ? text
        : `${text.slice(0, MAX_EXCERPT_CHARS)}\n[truncated]`;
  return `${headerParts.join(" ")}\n${body}`;
}

function formatContradictions(contradictions: Contradiction[]): string {
  if (contradictions.length === 0) {
    return "(none)";
  }
  return contradictions
    .map((contradiction) => {
      const claims = contradiction.claims
        .map((claim) => `${claim.sourceId}: ${claim.value} ("${claim.quote}")`)
        .join("; ");
      const status = contradiction.resolved ? "resolved" : "unresolved";
      return `- ${contradiction.topic} [${status}] ${claims} -> ${contradiction.resolution}`;
    })
    .join("\n");
}

/**
 * Run the clean-context judge against one research bundle.
 *
 * Calls the supplied LLM client, parses the strict JSON response and records a
 * `gen_ai.execute_tool` span named `research.llm_judge` through the tracer.
 *
 * @param input - Monument, claims, source excerpts and contradictions to judge.
 * @param llmClient - LLM boundary (Fireworks Nexus in production, mock in tests).
 * @param tracer - Trace recorder; defaults to the no-op tracer.
 * @returns Validated judge result with citation precision and RACE scores.
 */
export async function runResearchJudge(
  input: JudgeInput,
  llmClient: ResearchLlmClient,
  tracer: TraceRecorder = NOOP_TRACER,
): Promise<JudgeResult> {
  const sourcedClaims = input.claims.filter((claim) => claim.status === "sourced");
  const prompt = buildJudgePrompt(
    input.claims,
    input.sourceExcerpts,
    input.contradictions,
    input.monument,
  );
  return tracer.withToolSpan(
    "research.llm_judge",
    {
      monument: input.monument,
      sourcedClaims: sourcedClaims.length,
      excerpts: input.sourceExcerpts.length,
      contradictions: input.contradictions.length,
    },
    async () => {
      const result = await completeJsonWithRetry(
        llmClient,
        {
          system: JUDGE_SYSTEM_PROMPT,
          messages: [{ role: "user", content: prompt }],
          maxTokens: JUDGE_MAX_TOKENS,
          temperature: 0,
        },
        (text) => buildJudgeResult(text, sourcedClaims),
      );
      return {
        result,
        outputText: `citationPrecision=${result.citationPrecision} raceScore=${result.raceScore}`,
      };
    },
  );
}

function buildJudgeResult(text: string, sourcedClaims: ExtractedClaim[]): JudgeResult {
  const raw = parseJudgeResponse(text);
  const sourcedIds = new Set(sourcedClaims.map((claim) => claim.id));
  const warnings: string[] = [];
  const byId = new Map<string, ClaimJudgement>();
  for (const entry of raw.claimJudgements) {
    const verdict = parseVerdict(entry.verdict, entry.claimId);
    if (!sourcedIds.has(entry.claimId)) {
      warnings.push(`Judge returned a verdict for unknown claim ${entry.claimId}; ignored.`);
      continue;
    }
    if (byId.has(entry.claimId)) {
      warnings.push(`Judge returned a duplicate verdict for claim ${entry.claimId}; kept first.`);
      continue;
    }
    byId.set(entry.claimId, { claimId: entry.claimId, verdict, reason: entry.reason });
  }
  const claimJudgements = sourcedClaims.map((claim) => {
    const found = byId.get(claim.id);
    if (found) {
      return found;
    }
    warnings.push(`Judge omitted claim ${claim.id}; counted as UNSUPPORTED.`);
    return { claimId: claim.id, verdict: "UNSUPPORTED" as const, reason: "missing verdict" };
  });
  const supportedCount = claimJudgements.filter(
    (judgement) => judgement.verdict === "SUPPORTED",
  ).length;
  const evaluatedCount = sourcedClaims.length;
  let citationPrecision = 1;
  if (evaluatedCount === 0) {
    warnings.push("No sourced claims to evaluate; citationPrecision defaulted to 1.0.");
  } else {
    citationPrecision = round4(supportedCount / evaluatedCount);
  }
  const race = raw.race;
  const raceScore = round4(
    (race.completeness +
      race.honestyOnUncertainty +
      race.contradictionTransparency +
      race.architecturalActionability) /
      4,
  );
  return {
    claimJudgements,
    citationPrecision,
    supportedCount,
    evaluatedCount,
    race,
    raceScore,
    summary: raw.summary,
    recommendations: raw.recommendations,
    warnings,
  };
}

function parseJudgeResponse(text: string): RawJudgeResponse {
  const jsonText = extractJsonObject(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Judge response is not valid JSON: ${message}`);
  }
  const result = RawJudgeResponseSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Judge response failed schema validation: ${result.error.message}`);
  }
  return result.data;
}

function parseVerdict(rawVerdict: string, claimId: string): JudgeVerdict {
  const normalized = rawVerdict.trim().toUpperCase();
  const parsed = JudgeVerdictSchema.safeParse(normalized);
  if (!parsed.success) {
    throw new Error(
      `Judge returned invalid verdict "${rawVerdict}" for claim ${claimId}; expected one of ${JUDGE_VERDICTS.join(", ")}.`,
    );
  }
  return parsed.data;
}

function extractJsonObject(text: string): string {
  const trimmed = text.trim();
  const fenceMatch = trimmed.match(/```(?:json)?([\s\S]*?)```/i);
  const candidate = fenceMatch?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    const preview = trimmed.slice(0, 120);
    throw new Error(`Judge response contains no JSON object; got: ${preview}`);
  }
  return candidate.slice(start, end + 1);
}

function round4(value: number): number {
  return Math.round(value * PRECISION_ROUNDING) / PRECISION_ROUNDING;
}
