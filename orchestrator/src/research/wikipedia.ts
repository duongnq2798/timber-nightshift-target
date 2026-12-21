/**
 * Tier 1 discovery: Wikipedia Action API (vi + en) search, plain-text extracts and
 * external links.
 *
 * External links come back in the same article call so the router can archive curated
 * references without paying for a search API.
 */

import { getMediaWikiJson } from "./mediawiki.js";

export type WikipediaLang = "vi" | "en";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export const WIKIPEDIA_USER_AGENT =
  "TimberHeritageResearch/3.1 (https://github.com/duongnq2798/timber)";

const DEFAULT_SEARCH_LIMIT = 10;
const MAX_EXTRACT_CHARS = 12000;
const MAX_EXTERNAL_LINKS = 50;

export interface WikipediaSearchResult {
  title: string;
  snippet: string;
  pageId: number;
  url: string;
}

export interface WikipediaArticle {
  title: string;
  canonicalUrl: string;
  lang: WikipediaLang;
  extract: string;
  externalLinks: string[];
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function decodeBasicEntities(input: string): string {
  return input
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function removeTags(input: string): string {
  let out = "";
  let pos = 0;
  for (;;) {
    const start = input.indexOf("<", pos);
    if (start === -1) break;
    const end = input.indexOf(">", start + 1);
    if (end === -1) break;
    if (end === start + 1) {
      // "<>" is not a tag; keep "<" and continue scanning after it.
      out += input.slice(pos, start + 1);
      pos = start + 1;
      continue;
    }
    out += input.slice(pos, start);
    pos = end + 1;
  }
  return out + input.slice(pos);
}

function stripHtml(input: string): string {
  return decodeBasicEntities(removeTags(input))
    .replace(/\s+/g, " ")
    .trim();
}

function articleUrl(title: string, lang: WikipediaLang): string {
  const slug = encodeURIComponent(title.trim().replace(/ /g, "_"));
  return `https://${lang}.wikipedia.org/wiki/${slug}`;
}

async function getJson(url: string, fetchImpl: FetchLike): Promise<unknown> {
  return getMediaWikiJson(url, {
    userAgent: WIKIPEDIA_USER_AGENT,
    fetchImpl,
    label: "Wikipedia API",
  });
}

function parseSearchHits(data: unknown, lang: WikipediaLang): WikipediaSearchResult[] {
  const queryBlock = asRecord(asRecord(data)["query"]);
  const rawHits = Array.isArray(queryBlock["search"]) ? queryBlock["search"] : [];
  const results: WikipediaSearchResult[] = [];
  for (const hit of rawHits) {
    const record = asRecord(hit);
    const title = typeof record["title"] === "string" ? record["title"].trim() : "";
    if (!title) continue;
    results.push({
      title,
      snippet: stripHtml(typeof record["snippet"] === "string" ? record["snippet"] : ""),
      pageId: typeof record["pageid"] === "number" ? record["pageid"] : 0,
      url: articleUrl(title, lang),
    });
  }
  return results;
}

/**
 * Search Wikipedia in one language.
 *
 * @param query - Free-text search query.
 * @param lang - Wikipedia language edition.
 * @param fetchImpl - Optional fetch implementation (tests inject a mock).
 * @param limit - Maximum number of hits to request.
 * @returns Ranked search hits with canonical article URLs; empty for a blank query.
 */
export async function searchWikipedia(
  query: string,
  lang: WikipediaLang,
  fetchImpl: FetchLike = fetch,
  limit: number = DEFAULT_SEARCH_LIMIT,
): Promise<WikipediaSearchResult[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const params = new URLSearchParams({
    action: "query",
    list: "search",
    srsearch: trimmed,
    srlimit: String(limit),
    format: "json",
    origin: "*",
  });
  const url = `https://${lang}.wikipedia.org/w/api.php?${params.toString()}`;
  const data = await getJson(url, fetchImpl);
  return parseSearchHits(data, lang);
}

function parseExternalLinks(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const links: string[] = [];
  for (const item of raw) {
    const link = asRecord(item)["*"];
    if (typeof link !== "string" || !/^https?:\/\//i.test(link)) continue;
    if (seen.has(link)) continue;
    seen.add(link);
    links.push(link);
    if (links.length >= MAX_EXTERNAL_LINKS) break;
  }
  return links;
}

function findFirstPage(data: unknown): Record<string, unknown> | undefined {
  const pages = asRecord(asRecord(asRecord(data)["query"])["pages"]);
  const first = Object.values(pages)[0];
  return first === undefined ? undefined : asRecord(first);
}

/**
 * Fetch one Wikipedia article as plain text plus its external links.
 *
 * @param title - Article title (spaces or underscores).
 * @param lang - Wikipedia language edition.
 * @param fetchImpl - Optional fetch implementation (tests inject a mock).
 * @returns Plain extract (capped), canonical URL and external links.
 * @throws When the API fails or the article does not exist.
 */
export async function fetchWikipediaArticle(
  title: string,
  lang: WikipediaLang,
  fetchImpl: FetchLike = fetch,
): Promise<WikipediaArticle> {
  const params = new URLSearchParams({
    action: "query",
    prop: "extracts|extlinks|info",
    explaintext: "1",
    exlimit: "1",
    inprop: "url",
    ellimit: String(MAX_EXTERNAL_LINKS),
    titles: title,
    redirects: "1",
    format: "json",
    origin: "*",
  });
  const url = `https://${lang}.wikipedia.org/w/api.php?${params.toString()}`;
  const page = findFirstPage(await getJson(url, fetchImpl));
  if (!page || typeof page["missing"] !== "undefined") {
    throw new Error(`Wikipedia article not found: ${title} (${lang})`);
  }
  const rawExtract = typeof page["extract"] === "string" ? page["extract"] : "";
  const canonicalUrl =
    typeof page["fullurl"] === "string" ? page["fullurl"] : articleUrl(title, lang);
  return {
    title: typeof page["title"] === "string" ? page["title"] : title,
    canonicalUrl,
    lang,
    extract: rawExtract.slice(0, MAX_EXTRACT_CHARS).trim(),
    externalLinks: parseExternalLinks(page["extlinks"]),
  };
}
