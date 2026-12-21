/**
 * Tier 1 photo discovery: Wikimedia Commons search filtered by resolution and license,
 * downloaded into the monument's ref-photos directory with SHA-256 proofs.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readImageSize } from "./image-size.js";
import { getMediaWikiJson } from "./mediawiki.js";
import { mentionsAnyTerm } from "./relevance.js";
import { PhotoProofSchema, type PhotoAngle, type PhotoProof } from "./types";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type PhotoDownloader = (url: string) => Promise<Uint8Array>;

export interface WikimediaPhotosOptions {
  outputDir: string;
  minWidthPx: number;
  limit: number;
  fetchImpl?: FetchLike;
  downloadImpl?: PhotoDownloader;
  onWarning?: (message: string) => void;
  /** Base backoff for throttled Commons calls (tests pass 0). */
  retryBaseDelayMs?: number;
  /**
   * Commons categories that hold only photos of the monument (Wikidata P373). Their files
   * are taken first and skip the relevance check; category listing does not use the
   * CirrusSearch backend, which live runs found throttled ("Search is currently too busy").
   */
  categories?: readonly string[];
  /** Names the photo title or description must mention; empty accepts every photo. */
  relevanceTerms?: readonly string[];
}

export const WIKIMEDIA_USER_AGENT =
  "TimberHeritageResearch/3.1 (https://github.com/duongnq2798/timber)";

const COMMONS_API_URL = "https://commons.wikimedia.org/w/api.php";
/**
 * Wikimedia serves a fixed set of thumbnail widths (…, 960, 1280, 1920, …); 1280 keeps
 * every reference photo around 0.3–0.8 MB instead of multi-MB originals in the repo.
 */
export const DEFAULT_THUMB_WIDTH_PX = 1280;
const MAX_PER_QUERY = 50;
const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const LICENSE_ALLOWLIST_PATTERN = /^(cc0|public domain|pd\b|cc[ -]by(?:[ -]sa)?(?:[ -]\d(?:\.\d)?)?)/i;
const LICENSE_FORBIDDEN_PATTERN = /\b(nc|nd|non-?commercial|no-?deriv)\b/i;

const WORD_START = "(?<![\\p{L}\\p{N}])";
const WORD_END = "(?![\\p{L}\\p{N}])";

function keywordPattern(words: readonly string[]): RegExp {
  return new RegExp(`${WORD_START}(?:${words.join("|")})${WORD_END}`, "iu");
}

/**
 * Angle keywords in English and Vietnamese. Boundaries are Unicode-aware: a plain `\b`
 * never matches after a Vietnamese letter such as "á" in "mái", so those keywords were dead.
 */
const ANGLE_KEYWORDS: ReadonlyArray<{ angle: PhotoAngle; pattern: RegExp }> = [
  {
    angle: "roof_detail",
    pattern: keywordPattern(["roofs?", "mái", "tiles?", "ngói", "eaves?", "ridge", "cupola"]),
  },
  {
    angle: "material_closeup",
    pattern: keywordPattern([
      "wood",
      "gỗ",
      "bricks?",
      "gạch",
      "gach",
      "stone",
      "đá",
      "columns?",
      "pillars?",
      "cột",
      "close-?up",
      "closeup",
      "details?",
      "chi tiết",
      "carvings?",
      "chạm",
      "windows?",
      "cửa sổ",
    ]),
  },
  {
    angle: "front_elevation",
    pattern: keywordPattern([
      "front",
      "facade",
      "façade",
      "elevation",
      "mặt tiền",
      "entrance",
      "chính diện",
      "gate",
      "cổng",
    ]),
  },
  { angle: "hero_3_4", pattern: keywordPattern(["hero", "three", "3/4", "angle", "perspective"]) },
  {
    angle: "context",
    pattern: keywordPattern(["context", "street", "surrounding", "aerial", "panorama", "lake", "hồ"]),
  },
];

interface Candidate {
  title: string;
  query: string;
  pageId: number;
  url: string;
  width: number;
  height: number;
  mimeType: string;
  license: string;
  author: string;
  description: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

/**
 * Normalize a raw license label before matching.
 *
 * @param raw - License string as returned by Commons extmetadata.
 * @returns Collapsed, trimmed label.
 */
export function normalizeLicense(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/**
 * Check whether a Commons license is in the reuse allowlist.
 *
 * Accepts CC0, CC BY, CC BY-SA and Public domain; rejects NC/ND variants and anything else.
 *
 * @param raw - License label or URL.
 * @returns True when the photo can be archived and reused.
 */
export function isAllowedLicense(raw: string): boolean {
  const license = normalizeLicense(raw);
  if (!license) return false;
  if (LICENSE_FORBIDDEN_PATTERN.test(license)) return false;
  return LICENSE_ALLOWLIST_PATTERN.test(license);
}

/**
 * Classify a photo angle from filename and description keywords.
 *
 * @param filename - Commons file title or filename.
 * @param description - Optional plain-text description.
 * @param queryHint - Search query that found the photo; used only when the title and
 *   description name no angle (an angle-targeted query such as "… roof").
 * @returns Best matching angle, defaulting to `context`.
 */
export function classifyPhotoAngle(filename: string, description = "", queryHint = ""): PhotoAngle {
  return matchAngle(`${filename} ${description}`) ?? matchAngle(queryHint) ?? "context";
}

function matchAngle(text: string): PhotoAngle | undefined {
  const haystack = text.normalize("NFC").toLowerCase().replace(/[_-]+/g, " ");
  for (const { angle, pattern } of ANGLE_KEYWORDS) {
    if (pattern.test(haystack)) return angle;
  }
  return undefined;
}

function slugify(input: string, maxLength = 60): string {
  const slug = input
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-");
  const trimmed = trimDashes(slug).slice(0, maxLength);
  return trimDashes(trimmed, false) || "photo";
}

function trimDashes(input: string, leading = true): string {
  let start = 0;
  let end = input.length;
  while (leading && start < end && input[start] === "-") start++;
  while (end > start && input[end - 1] === "-") end--;
  return input.slice(start, end);
}

function stripTags(input: string): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const open = input.indexOf("<", i);
    if (open === -1) break;
    const close = input.indexOf(">", open + 1);
    if (close === -1) break;
    if (close === open + 1) {
      // "<>" is not a tag: keep the "<" and keep scanning.
      out += input.slice(i, open + 1);
      i = open + 1;
      continue;
    }
    out += input.slice(i, open);
    i = close + 1;
  }
  return out + input.slice(i);
}

function stripHtml(input: string): string {
  return stripTags(input)
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function metaValue(extmetadata: Record<string, unknown>, key: string): string {
  const raw = asRecord(extmetadata[key])["value"];
  return typeof raw === "string" ? stripHtml(raw) : "";
}

function buildCategoryUrl(category: string): string {
  const title = category.startsWith("Category:") ? category : `Category:${category}`;
  const params = new URLSearchParams({
    action: "query",
    generator: "categorymembers",
    gcmtitle: title,
    gcmtype: "file",
    gcmlimit: String(MAX_PER_QUERY),
    prop: "imageinfo",
    iiprop: "url|size|mime|extmetadata",
    iiurlwidth: String(DEFAULT_THUMB_WIDTH_PX),
    format: "json",
    origin: "*",
  });
  return `${COMMONS_API_URL}?${params.toString()}`;
}

function buildSearchUrl(query: string, limit: number): string {
  const params = new URLSearchParams({
    action: "query",
    generator: "search",
    gsrsearch: `${query} filetype:bitmap`,
    gsrnamespace: "6",
    gsrlimit: String(Math.min(Math.max(limit * 2, 10), MAX_PER_QUERY)),
    prop: "imageinfo",
    iiprop: "url|size|mime|extmetadata",
    iiurlwidth: String(DEFAULT_THUMB_WIDTH_PX),
    format: "json",
    origin: "*",
  });
  return `${COMMONS_API_URL}?${params.toString()}`;
}

function numberField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  return typeof value === "number" ? value : 0;
}

function parseCandidate(page: Record<string, unknown>, query: string): Candidate | undefined {
  const info = Array.isArray(page["imageinfo"]) ? asRecord(page["imageinfo"][0]) : undefined;
  if (!info) return undefined;
  const thumbUrl = typeof info["thumburl"] === "string" ? info["thumburl"] : "";
  const originalUrl = typeof info["url"] === "string" ? info["url"] : "";
  const url = thumbUrl || originalUrl;
  // Commons reports thumbwidth = the requested width even when the original is smaller
  // (it then serves the original), so the original size is the upper bound.
  const originalWidth = numberField(info, "width");
  const originalHeight = numberField(info, "height");
  const thumbWidth = numberField(info, "thumbwidth");
  const useThumb = thumbUrl !== "" && thumbWidth > 0 && thumbWidth < originalWidth;
  const width = useThumb ? thumbWidth : originalWidth;
  const height = useThumb ? numberField(info, "thumbheight") : originalHeight;
  const mimeType = typeof info["mime"] === "string" ? info["mime"] : "";
  const rawTitle = typeof page["title"] === "string" ? page["title"] : "";
  if (!url || !rawTitle || width <= 0 || height <= 0) return undefined;
  const extmetadata = asRecord(info["extmetadata"]);
  return {
    title: rawTitle.replace(/^File:/i, ""),
    query,
    pageId: typeof page["pageid"] === "number" ? page["pageid"] : 0,
    url,
    width,
    height,
    mimeType,
    license: normalizeLicense(metaValue(extmetadata, "LicenseShortName")),
    author: metaValue(extmetadata, "Artist") || "Unknown",
    description: metaValue(extmetadata, "ImageDescription"),
  };
}

function isAcceptableCandidate(candidate: Candidate, minWidthPx: number): boolean {
  return (
    candidate.width >= minWidthPx &&
    ALLOWED_MIME_TYPES.has(candidate.mimeType) &&
    isAllowedLicense(candidate.license)
  );
}

async function queryCommons(
  url: string,
  hint: string,
  options: WikimediaPhotosOptions,
  fetchImpl: FetchLike,
): Promise<Candidate[]> {
  const data = asRecord(
    await getMediaWikiJson(url, {
      userAgent: WIKIMEDIA_USER_AGENT,
      fetchImpl,
      label: "Wikimedia Commons API",
      ...(options.retryBaseDelayMs === undefined ? {} : { baseDelayMs: options.retryBaseDelayMs }),
    }),
  );
  const pages = Object.values(asRecord(asRecord(data["query"])["pages"])).map(asRecord);
  pages.sort((left, right) => numberField(left, "index") - numberField(right, "index"));
  const candidates: Candidate[] = [];
  for (const page of pages) {
    const candidate = parseCandidate(page, hint);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

function extensionFor(mimeType: string): string {
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/webp") return "webp";
  return "jpg";
}

function defaultDownloader(fetchImpl: FetchLike): PhotoDownloader {
  return async (url: string): Promise<Uint8Array> => {
    const response = await fetchImpl(url, {
      headers: { "User-Agent": WIKIMEDIA_USER_AGENT },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} downloading ${url}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  };
}

async function downloadCandidate(
  candidate: Candidate,
  options: WikimediaPhotosOptions,
  downloadImpl: PhotoDownloader,
): Promise<PhotoProof> {
  const bytes = await downloadImpl(candidate.url);
  if (bytes.byteLength === 0) {
    throw new Error(`empty image body for ${candidate.title}`);
  }
  const measured = readImageSize(bytes);
  const width = measured?.width ?? candidate.width;
  const height = measured?.height ?? candidate.height;
  if (width < options.minWidthPx) {
    throw new Error(`stored image is ${width}px wide, below ${options.minWidthPx}px`);
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const id = `${slugify(candidate.title)}-${sha256.slice(0, 8)}`;
  const filename = `${id}.${extensionFor(candidate.mimeType)}`;
  const localPath = join(options.outputDir, filename);
  await writeFile(localPath, bytes);
  return PhotoProofSchema.parse({
    id,
    title: candidate.title,
    url: candidate.url,
    localPath,
    angle: classifyPhotoAngle(candidate.title, candidate.description, candidate.query),
    width,
    height,
    mimeType: candidate.mimeType,
    license: candidate.license,
    author: candidate.author,
    sha256,
  });
}

async function categoryPools(
  options: WikimediaPhotosOptions,
  fetchImpl: FetchLike,
): Promise<Candidate[][]> {
  const pools: Candidate[][] = [];
  for (const category of options.categories ?? []) {
    try {
      const found = await queryCommons(buildCategoryUrl(category), "", options, fetchImpl);
      pools.push(found.filter((candidate) => isAcceptableCandidate(candidate, options.minWidthPx)));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.onWarning?.(`Commons category skipped (${category}): ${message}`);
    }
  }
  return pools;
}

/**
 * Commons search pools. With categories present a failed search is only a warning (the
 * category already gave on-subject photos); without them the error is thrown.
 */
async function searchPools(
  queries: readonly string[],
  options: WikimediaPhotosOptions,
  fetchImpl: FetchLike,
  haveCategoryPhotos: boolean,
): Promise<Candidate[][]> {
  const pools: Candidate[][] = [];
  for (const query of queries) {
    try {
      const found = await queryCommons(buildSearchUrl(query, options.limit), query, options, fetchImpl);
      pools.push(
        found.filter(
          (candidate) =>
            isAcceptableCandidate(candidate, options.minWidthPx) &&
            mentionsAnyTerm(
              `${candidate.title} ${candidate.description}`,
              options.relevanceTerms ?? [],
            ),
        ),
      );
    } catch (error) {
      if (!haveCategoryPhotos) throw error;
      const message = error instanceof Error ? error.message : String(error);
      options.onWarning?.(`Commons search skipped ("${query}"): ${message}`);
    }
  }
  return pools;
}

/**
 * Pick candidates in two passes: first up to a fair share per pool (category pools, then
 * one pool per search query, so angle-targeted queries are not crowded out), then fill the
 * remaining slots in pool order. Each query is sent once.
 */
async function collectCandidates(
  queries: string[],
  options: WikimediaPhotosOptions,
  fetchImpl: FetchLike,
  seen: Set<string>,
): Promise<Candidate[]> {
  const active = queries.map((query) => query.trim()).filter((query) => query.length > 0);
  const fromCategories = await categoryPools(options, fetchImpl);
  const haveCategoryPhotos = fromCategories.some((pool) => pool.length > 0);
  const pools = [
    ...fromCategories,
    ...(await searchPools(active, options, fetchImpl, haveCategoryPhotos)),
  ];
  if (pools.length === 0) return [];
  const perPool = Math.max(1, Math.ceil(options.limit / pools.length));
  const accepted: Candidate[] = [];
  const take = (pool: Candidate[], cap: number): void => {
    let taken = 0;
    for (const candidate of pool) {
      if (accepted.length >= options.limit || taken >= cap) return;
      const key = candidate.pageId > 0 ? String(candidate.pageId) : candidate.title;
      if (seen.has(key)) continue;
      seen.add(key);
      accepted.push(candidate);
      taken += 1;
    }
  };
  for (const pool of pools) take(pool, perPool);
  for (const pool of pools) take(pool, options.limit);
  return accepted;
}

/**
 * Search Wikimedia Commons for monument photos, filter by width and license, download
 * them into `outputDir` and return proof records.
 *
 * @param queries - Bilingual search queries.
 * @param options - Output directory, minimum width, limit and injectable fetch/download.
 * @returns Photo proofs for every downloaded photo, in query order.
 * @throws When a Commons API request fails; per-photo download failures are reported via
 *   `onWarning` and skipped.
 */
export async function fetchWikimediaPhotos(
  queries: string[],
  options: WikimediaPhotosOptions,
): Promise<PhotoProof[]> {
  if (!options.outputDir) throw new Error("fetchWikimediaPhotos: outputDir is required");
  if (!Number.isInteger(options.minWidthPx) || options.minWidthPx <= 0) {
    throw new Error("fetchWikimediaPhotos: minWidthPx must be a positive integer");
  }
  if (!Number.isInteger(options.limit) || options.limit < 0) {
    throw new Error("fetchWikimediaPhotos: limit must be a non-negative integer");
  }
  if (options.limit === 0) return [];
  const fetchImpl = options.fetchImpl ?? fetch;
  const downloadImpl = options.downloadImpl ?? defaultDownloader(fetchImpl);
  const candidates = await collectCandidates(queries, options, fetchImpl, new Set());
  if (candidates.length === 0) return [];
  await mkdir(options.outputDir, { recursive: true });
  const proofs: PhotoProof[] = [];
  for (const candidate of candidates) {
    try {
      proofs.push(await downloadCandidate(candidate, options, downloadImpl));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.onWarning?.(`Wikimedia photo skipped (${candidate.title}): ${message}`);
    }
  }
  return proofs;
}
