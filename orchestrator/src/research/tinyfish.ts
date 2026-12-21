/**
 * TinyFish client for Tier 2 (TinySearch / TinyFetch) and Tier 3 (TinyResearch Deep).
 *
 * The client is optional: when `TINYFISH_API_KEY` is unset every call returns a graceful
 * `{ available: false, reason }` outcome so the router keeps working with Tier 1 and
 * direct HTTP proof fetching. Tier 3 is hard-gated: it never touches the network unless
 * `approveDeepResearch === true` and a non-empty `escalationReason` is supplied.
 */

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export const TINYFISH_DEFAULT_BASE_URL = "https://api.tinyfish.ai/v1";
export const TINYFISH_UNAVAILABLE_REASON = "TINYFISH_API_KEY unset";
export const TINYFISH_DEEP_RESEARCH_ESTIMATED_COST_USD = 2.0;

export const TINYFISH_ENDPOINTS = {
  search: "/search",
  fetch: "/fetch",
  deepResearch: "/research/deep",
} as const;

export interface TinyFishOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
}

export interface TinyFishUnavailable {
  available: false;
  reason: string;
}

export interface TinySearchCandidate {
  url: string;
  title: string;
  snippet: string;
}

export type TinySearchOutcome =
  | { available: true; results: TinySearchCandidate[] }
  | TinyFishUnavailable;

export type TinyFetchOutcome =
  | { available: true; url: string; markdown: string; text: string }
  | TinyFishUnavailable;

export type TinyResearchOutcome =
  | { status: "awaiting_approval"; reason: string; estimatedCostUsd: number }
  | { status: "completed"; reportMarkdown: string; costUsd: number }
  | { status: "unavailable"; reason: string };

export interface TinySearchOptions extends TinyFishOptions {
  limit?: number;
}

export interface TinyResearchDeepOptions extends TinyFishOptions {
  approveDeepResearch: boolean;
  escalationReason?: string;
  estimatedCostUsd?: number;
  maxCostUsd?: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

/**
 * Resolve the TinyFish API key from options or the environment.
 *
 * @param options - Optional explicit key.
 * @returns The trimmed key, or an empty string when unset.
 */
export function resolveTinyFishKey(options: TinyFishOptions = {}): string {
  const explicit = options.apiKey?.trim();
  if (explicit) return explicit;
  return process.env.TINYFISH_API_KEY?.trim() ?? "";
}

/**
 * Report whether TinyFish calls can be made.
 *
 * @param options - Optional explicit key.
 * @returns True when an API key is configured.
 */
export function isTinyFishAvailable(options: TinyFishOptions = {}): boolean {
  return resolveTinyFishKey(options).length > 0;
}

function unavailable(): TinyFishUnavailable {
  return { available: false, reason: TINYFISH_UNAVAILABLE_REASON };
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

async function postTinyFish(
  endpoint: string,
  body: Record<string, unknown>,
  apiKey: string,
  options: TinyFishOptions,
): Promise<unknown> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = stripTrailingSlashes(options.baseUrl ?? TINYFISH_DEFAULT_BASE_URL);
  const response = await fetchImpl(`${baseUrl}${endpoint}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`TinyFish request failed: HTTP ${response.status} on ${endpoint}`);
  }
  return response.json();
}

function parseSearchResults(payload: unknown): TinySearchCandidate[] {
  const body = asRecord(payload);
  const data = asRecord(body["data"]);
  const raw = Array.isArray(body["results"])
    ? body["results"]
    : Array.isArray(data["results"])
      ? data["results"]
      : [];
  const results: TinySearchCandidate[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    const url = typeof record["url"] === "string" ? record["url"] : "";
    if (!url) continue;
    results.push({
      url,
      title: typeof record["title"] === "string" ? record["title"] : "",
      snippet:
        typeof record["snippet"] === "string"
          ? record["snippet"]
          : typeof record["content"] === "string"
            ? record["content"]
            : "",
    });
  }
  return results;
}

/**
 * Tier 2 search through TinyFish.
 *
 * @param query - Search query.
 * @param options - API key, base URL, fetch implementation and result limit.
 * @returns Candidate URLs and snippets, or an unavailable outcome without a key.
 */
export async function tinySearch(
  query: string,
  options: TinySearchOptions = {},
): Promise<TinySearchOutcome> {
  const trimmed = query.trim();
  if (!trimmed) throw new Error("tinySearch: query must not be empty");
  const apiKey = resolveTinyFishKey(options);
  if (!apiKey) return unavailable();
  const payload = await postTinyFish(
    TINYFISH_ENDPOINTS.search,
    { query: trimmed, limit: options.limit ?? 5 },
    apiKey,
    options,
  );
  return { available: true, results: parseSearchResults(payload) };
}

/**
 * Tier 2 clean page fetch through TinyFish.
 *
 * @param url - Page URL to fetch.
 * @param options - API key, base URL and fetch implementation.
 * @returns Clean markdown/text, or an unavailable outcome without a key.
 */
export async function tinyFetch(
  url: string,
  options: TinyFishOptions = {},
): Promise<TinyFetchOutcome> {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error(`tinyFetch: url must be http(s), got "${url}"`);
  }
  const apiKey = resolveTinyFishKey(options);
  if (!apiKey) return unavailable();
  const payload = await postTinyFish(
    TINYFISH_ENDPOINTS.fetch,
    { url: trimmed, format: "markdown" },
    apiKey,
    options,
  );
  const body = asRecord(payload);
  const data = asRecord(body["data"]);
  const markdown = firstString([body["markdown"], data["markdown"], body["content"], body["text"]]);
  return { available: true, url: trimmed, markdown, text: markdown };
}

function firstString(candidates: unknown[]): string {
  for (const value of candidates) {
    if (typeof value === "string") return value;
  }
  return "";
}

function approvalBlocker(options: TinyResearchDeepOptions, cost: number): string | undefined {
  if (options.approveDeepResearch !== true) {
    return "Tier 3 deep research blocked: approveDeepResearch must be true";
  }
  if (!options.escalationReason || options.escalationReason.trim().length === 0) {
    return "Tier 3 deep research blocked: escalationReason is required";
  }
  if (options.maxCostUsd !== undefined && cost > options.maxCostUsd) {
    return `Tier 3 deep research blocked: estimated cost $${cost} exceeds budget $${options.maxCostUsd}`;
  }
  return undefined;
}

/**
 * Tier 3 deep research through TinyFish (paid, ~$2 per run).
 *
 * Hard-gated: returns `awaiting_approval` without any network call when
 * `approveDeepResearch !== true`, `escalationReason` is blank, or the estimated cost
 * exceeds `maxCostUsd`.
 *
 * @param goal - Research goal to investigate.
 * @param options - Approval flag, escalation reason, cost guard and API options.
 * @returns Approval blocker, completed report with cost, or unavailable outcome.
 */
export async function tinyResearchDeep(
  goal: string,
  options: TinyResearchDeepOptions,
): Promise<TinyResearchOutcome> {
  const trimmedGoal = goal.trim();
  if (!trimmedGoal) throw new Error("tinyResearchDeep: goal must not be empty");
  const estimatedCostUsd = options.estimatedCostUsd ?? TINYFISH_DEEP_RESEARCH_ESTIMATED_COST_USD;
  const blocker = approvalBlocker(options, estimatedCostUsd);
  if (blocker) return { status: "awaiting_approval", reason: blocker, estimatedCostUsd };
  const apiKey = resolveTinyFishKey(options);
  if (!apiKey) return { status: "unavailable", reason: TINYFISH_UNAVAILABLE_REASON };
  const payload = await postTinyFish(
    TINYFISH_ENDPOINTS.deepResearch,
    { goal: trimmedGoal, escalationReason: options.escalationReason?.trim() ?? "" },
    apiKey,
    options,
  );
  const body = asRecord(payload);
  const data = asRecord(body["data"]);
  const reportMarkdown = firstString([
    body["reportMarkdown"],
    body["report"],
    body["markdown"],
    data["reportMarkdown"],
    data["report"],
  ]);
  const reportedCost = body["costUsd"];
  const costUsd = typeof reportedCost === "number" ? reportedCost : estimatedCostUsd;
  return { status: "completed", reportMarkdown, costUsd };
}
