/**
 * Lead Planner for Stage 0 (step 0.1) and the Fireworks Nexus LLM client shared by the
 * research modules.
 *
 * The planner asks Fireworks Nexus (`auto`, Anthropic-compatible `/messages` endpoint) to
 * decompose a monument into structural parts, sub-questions, bilingual search queries and
 * target parameters, then validates the answer with `ResearchPlanSchema`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubString } from "../scrub.js";
import { NOOP_TRACER, type StageName, type TraceRecorder } from "../types.js";
import {
  ResearchPlanSchema,
  type ResearchLlmClient,
  type ResearchLlmRequest,
  type ResearchLlmResponse,
  type ResearchPlan,
} from "./types.js";

export const NEXUS_MESSAGES_URL = "https://api.fireworks.ai/inference/v1/messages";
export const NEXUS_MODEL = "auto";
export const NEXUS_API_KEY_HEADER = "X-Fireworks-Api-Key";

export const ANTHROPIC_VERSION = "2023-06-01";
/**
 * Nexus `auto` may route to a reasoning model whose thinking tokens count against
 * max_tokens; 4096 left extractor replies with thinking only and no text in live runs.
 */
export const DEFAULT_MAX_TOKENS = 16384;
const DEFAULT_TEMPERATURE = 0;
const RESEARCH_STAGE: StageName = "research";

const DEFAULT_SETTINGS_PATH = fileURLToPath(
  new URL("../../../.claude/settings.local.json", import.meta.url),
);

/** Options for {@link createFireworksLlmClient}. */
export interface FireworksLlmClientOptions {
  /** Explicit API key; skips env and settings lookup. */
  apiKey?: string;
  /** Environment map read for `NEXUS_API_KEY`; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Path to `.claude/settings.local.json` used as key fallback. */
  settingsPath?: string;
  /** Endpoint override; defaults to the Fireworks Nexus `/messages` URL. */
  endpoint?: string;
  /** Fetch implementation override for unit tests. */
  fetchImpl?: typeof fetch;
}

/** Input accepted by {@link generateResearchPlan}. */
export interface ResearchPlanInput {
  monument: string;
  nameVi: string;
  nameEn: string;
}

function parseCustomHeadersKey(headerBlock: string): string | undefined {
  for (const line of headerBlock.split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const name = line.slice(0, separator).trim().toLowerCase();
    if (name === NEXUS_API_KEY_HEADER.toLowerCase()) {
      const value = line.slice(separator + 1).trim();
      if (value.length > 0) return value;
    }
  }
  return undefined;
}

function keyFromSettingsFile(settingsPath: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(settingsPath, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  const direct = record[NEXUS_API_KEY_HEADER];
  if (typeof direct === "string" && direct.trim().length > 0) return direct.trim();
  const env = record["env"];
  if (typeof env !== "object" || env === null) return undefined;
  const envRecord = env as Record<string, unknown>;
  const envValue = envRecord[NEXUS_API_KEY_HEADER];
  if (typeof envValue === "string" && envValue.trim().length > 0) return envValue.trim();
  const headers = envRecord["ANTHROPIC_CUSTOM_HEADERS"];
  if (typeof headers === "string") return parseCustomHeadersKey(headers);
  return undefined;
}

/**
 * Resolve the Fireworks Nexus API key: explicit option, then `NEXUS_API_KEY`, then the
 * `X-Fireworks-Api-Key` header in `.claude/settings.local.json`. Never logged.
 *
 * @param options - Optional key, env and settings path overrides.
 * @returns The API key.
 * @throws When no key is configured.
 */
export function resolveFireworksApiKey(options: FireworksLlmClientOptions = {}): string {
  const explicit = options.apiKey?.trim();
  if (explicit) return explicit;
  const env = options.env ?? process.env;
  const fromEnv = env["NEXUS_API_KEY"]?.trim();
  if (fromEnv) return fromEnv;
  const settingsPath = options.settingsPath ?? DEFAULT_SETTINGS_PATH;
  const fromSettings = keyFromSettingsFile(settingsPath);
  if (fromSettings) return fromSettings;
  throw new Error(
    `NEXUS_API_KEY is not set and ${NEXUS_API_KEY_HEADER} was not found in ${settingsPath}. ` +
      "Set NEXUS_API_KEY or add the Fireworks header to .claude/settings.local.json.",
  );
}

interface AnthropicResponseBody {
  stop_reason?: string;
  model?: string;
  content?: Array<{ type?: string; text?: string }>;
  usage?: { input_tokens?: number; output_tokens?: number };
}

function extractResponseText(body: AnthropicResponseBody): string {
  const blocks = Array.isArray(body.content) ? body.content : [];
  const text = blocks
    .filter((block) => block.type === "text" || block.type === undefined)
    .map((block) => block.text ?? "")
    .join("")
    .trim();
  if (text.length === 0) {
    const kinds = blocks.map((block) => block.type ?? "text").join(",") || "none";
    throw new Error(
      `Fireworks Nexus returned an empty message (stop_reason=${body.stop_reason ?? "unknown"}, ` +
        `model=${body.model ?? "unknown"}, blocks=${kinds})`,
    );
  }
  return text;
}

function buildRequestBody(request: ResearchLlmRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: NEXUS_MODEL,
    max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
    temperature: request.temperature ?? DEFAULT_TEMPERATURE,
    messages: request.messages,
  };
  if (request.system !== undefined) body["system"] = request.system;
  if (request.disableThinking === true) body["thinking"] = { type: "disabled" };
  return body;
}

function errorSnippet(text: string): string {
  return scrubString(text).slice(0, 300);
}

/**
 * Create a `ResearchLlmClient` backed by Fireworks Nexus (`auto`, Anthropic format).
 *
 * The API key comes from `options.apiKey`, then `NEXUS_API_KEY`, then the
 * `X-Fireworks-Api-Key` header stored in `.claude/settings.local.json`. The key is never
 * logged or included in error messages.
 *
 * @param options - Optional key, env, settings path, endpoint and fetch overrides.
 * @returns A client whose `complete()` calls `POST /inference/v1/messages`.
 */
export function createFireworksLlmClient(
  options: FireworksLlmClientOptions = {},
): ResearchLlmClient {
  const apiKey = resolveFireworksApiKey(options);
  const endpoint = options.endpoint ?? NEXUS_MESSAGES_URL;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    async complete(request: ResearchLlmRequest): Promise<ResearchLlmResponse> {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          authorization: `Bearer ${apiKey}`,
          "anthropic-version": ANTHROPIC_VERSION,
        },
        body: JSON.stringify(buildRequestBody(request)),
      });
      if (!response.ok) {
        const detail = errorSnippet(await response.text().catch(() => ""));
        throw new Error(`Fireworks Nexus request failed with HTTP ${response.status}: ${detail}`);
      }
      const body = (await response.json()) as AnthropicResponseBody;
      return {
        text: extractResponseText(body),
        inputTokens: body.usage?.input_tokens ?? 0,
        outputTokens: body.usage?.output_tokens ?? 0,
      };
    },
  };
}

/**
 * Parse JSON from an LLM reply, tolerating markdown fences and surrounding prose.
 *
 * @param content - Raw model text.
 * @returns The parsed JSON value.
 */
export function parseLlmJson(content: string): unknown {
  const trimmed = content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```$/, "")
    .trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to extract the outermost object or array from prose.
  }
  const objectStart = trimmed.indexOf("{");
  const objectEnd = trimmed.lastIndexOf("}");
  if (objectStart >= 0 && objectEnd > objectStart) {
    return JSON.parse(trimmed.slice(objectStart, objectEnd + 1));
  }
  const arrayStart = trimmed.indexOf("[");
  const arrayEnd = trimmed.lastIndexOf("]");
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    return JSON.parse(trimmed.slice(arrayStart, arrayEnd + 1));
  }
  throw new Error("LLM response did not contain valid JSON");
}

/** Attempts made by {@link completeJsonWithRetry}: the first call plus two retries. */
export const LLM_JSON_ATTEMPTS = 3;
/** Highest max_tokens a retry may raise a truncated request to. */
export const MAX_TOKENS_CEILING = 32_768;

function hitTokenLimit(response: ResearchLlmResponse | undefined, maxTokens: number): boolean {
  return response?.outputTokens !== undefined && response.outputTokens >= maxTokens;
}

/**
 * Complete an LLM request whose reply must parse, with up to two retries.
 *
 * - A reply cut off at max_tokens (empty reasoning-only reply, or JSON truncated at the
 *   limit) is retried with the original messages, twice the token budget (up to
 *   {@link MAX_TOKENS_CEILING}) and thinking disabled: Nexus `auto` may route to a
 *   reasoning model whose thinking ran past 32k tokens on one long Vietnamese source.
 * - Any other failed call (HTTP error, empty reply) is retried unchanged.
 * - A complete reply that does not parse goes back to the model with the error, asking
 *   for the full corrected JSON (live replies had a missing comma).
 *
 * @param llmClient - LLM boundary.
 * @param request - The original request.
 * @param parse - Parser that throws on invalid text.
 * @param attempts - Total attempts (default {@link LLM_JSON_ATTEMPTS}).
 * @returns The parsed value.
 * @throws The last error when every attempt fails.
 */
export async function completeJsonWithRetry<T>(
  llmClient: ResearchLlmClient,
  request: ResearchLlmRequest,
  parse: (text: string) => T,
  attempts: number = LLM_JSON_ATTEMPTS,
): Promise<T> {
  let current: ResearchLlmRequest = request;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const maxTokens = current.maxTokens ?? DEFAULT_MAX_TOKENS;
    const raised: ResearchLlmRequest = {
      ...request,
      maxTokens: Math.min(maxTokens * 2, MAX_TOKENS_CEILING),
      disableThinking: true,
    };
    let response: ResearchLlmResponse | undefined;
    try {
      response = await llmClient.complete(current);
      return parse(response.text);
    } catch (error) {
      lastError = error;
      const reason = error instanceof Error ? error.message : String(error);
      if (response === undefined) {
        current = reason.includes("stop_reason=max_tokens") ? raised : current;
      } else if (hitTokenLimit(response, maxTokens)) {
        current = raised;
      } else {
        current = {
          ...current,
          messages: [
            ...request.messages,
            { role: "assistant", content: response.text },
            {
              role: "user",
              content:
                `Your reply could not be used: ${reason.slice(0, 300)}. ` +
                "Reply again with the complete corrected JSON object only, no prose.",
            },
          ],
        };
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

const PLANNER_SYSTEM_PROMPT = [
  "You are the Lead Planner for a heritage architecture research pipeline.",
  "Reply with a single JSON object only, no prose and no markdown fences.",
  "The JSON must have these keys:",
  "- monument: string slug",
  "- nameVi, nameEn: strings",
  "- buildingTypology: short English classification " +
    "(e.g. pavilion_on_pillar, two_storey_pavilion, brick_tower, tiled_roof_bridge)",
  "- structuralParts: 5 to 15 short part names",
  "- subQuestions: array of { id, question, priority: 'critical'|'nice_to_have', expectedType }",
  "- searchQueries: array of bilingual (Vietnamese and English) search queries, " +
    "covering dimensions, history/materials and photo angles",
  "- targetParams: at least 12 entries of { key, unit, description, critical } " +
    "using dotted keys like 'pillar.diameter'",
  "- spatialTopology: { entryAxis, columnLayout, clearanceNotes, gableClosure? }",
  "- geo: { lat, lon, sourceId? } in WGS-84 decimal degrees",
  "",
  "Mandatory critical sub-questions — scalar counts alone are never enough:",
  "1. Plan and column spatial topology: which side the entrance faces (entryAxis), " +
    "how the columns are laid out on the plan (columnLayout) and which zones must stay " +
    "clear for the stairs and doorway (entryClearance). Never ask only 'how many columns'.",
  "2. Roof gable and beam junction geometry (gableClosure): how the gable ends close " +
    "and how beams meet the plaster without piercing it.",
  "3. Real WGS-84 geographic coordinates (lat, lon) of the monument for the atlas map.",
].join("\n");

function buildPlannerPrompt(input: ResearchPlanInput): string {
  return [
    `Plan the Stage 0 research for monument slug "${input.monument}".`,
    `Vietnamese name: ${input.nameVi}. English name: ${input.nameEn}.`,
    "Identify the building typology, decompose the structure into its main parts,",
    "list sub-questions, produce bilingual search queries and a target-parameter table",
    "that a 3D model would need (dimensions in metres, counts as count).",
    "Include critical sub-questions on:",
    "- the plan and column layout plus the entrance/stair clearance zone " +
      "(entryAxis, columnLayout, entryClearance), never only a scalar column count;",
    "- the roof gable closure and beam-to-plaster junctions (gableClosure);",
    "- the monument's real WGS-84 coordinates (lat, lon) for the atlas pin.",
    "Fill spatialTopology and geo when the monument's location and layout are known.",
  ].join("\n");
}

function coercePlan(raw: unknown, input: ResearchPlanInput): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  return {
    ...(raw as Record<string, unknown>),
    monument: input.monument,
    nameVi: input.nameVi,
    nameEn: input.nameEn,
  };
}

/**
 * Generate a validated research plan for a monument with the Lead Planner LLM call.
 *
 * The caller-supplied monument slug and names override any value the model returns.
 *
 * @param input - Monument slug plus Vietnamese and English names.
 * @param llmClient - LLM boundary (Fireworks Nexus in production, mock in tests).
 * @param tracer - Optional trace recorder; defaults to the no-op tracer.
 * @returns A `ResearchPlan` validated by `ResearchPlanSchema`.
 * @throws Error when the model reply is not JSON or fails schema validation.
 */
export async function generateResearchPlan(
  input: ResearchPlanInput,
  llmClient: ResearchLlmClient,
  tracer: TraceRecorder = NOOP_TRACER,
): Promise<ResearchPlan> {
  return tracer.withStageSpan(RESEARCH_STAGE, { step: "0.1" }, () =>
    completeJsonWithRetry(
      llmClient,
      {
        system: PLANNER_SYSTEM_PROMPT,
        messages: [{ role: "user", content: buildPlannerPrompt(input) }],
        temperature: DEFAULT_TEMPERATURE,
      },
      (text) => {
        const result = ResearchPlanSchema.safeParse(coercePlan(parseLlmJson(text), input));
        if (!result.success) {
          throw new Error(`Research plan failed schema validation: ${result.error.message}`);
        }
        return result.data;
      },
    ),
  );
}
