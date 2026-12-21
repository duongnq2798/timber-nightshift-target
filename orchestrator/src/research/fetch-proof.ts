/**
 * Deterministic source fetch and proof archiver: HTTP 200 only, HTML reduced to clean
 * text, SHA-256 + byte length + token estimate recorded, snapshot written to disk.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  FetchedSourceProofSchema,
  type DiscoveryTier,
  type FetchedSourceProof,
  type SourceAuthorityTier,
} from "./types";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export const RESEARCH_USER_AGENT =
  "TimberHeritageResearch/3.1 (https://github.com/duongnq2798/timber)";

export interface SourceCandidate {
  id: string;
  url: string;
  title?: string;
  publisher?: string;
  lang?: string;
  discoveryTier: DiscoveryTier;
  discoveryProvider: string;
  canonicalUrl?: string;
  authorityTier?: SourceAuthorityTier;
}

export interface FetchAndArchiveOptions {
  snapshotDir: string;
  fetchImpl?: FetchLike;
  authorityTier?: SourceAuthorityTier;
}

export interface ArchiveTextInput {
  candidate: SourceCandidate;
  text: string;
  snapshotDir: string;
  httpStatus?: number;
  authorityTier?: SourceAuthorityTier;
}

const STRIP_BLOCK_PATTERN =
  /<(script|style|nav|footer|svg|noscript|template|head)\b[^>]*>[\s\S]*?<\/\1>/gi;
const COMMENT_PATTERN = /<!--[\s\S]*?-->/g;

/**
 * Replace every `<...>` tag (at least one character between the brackets) with a space.
 * Linear-time equivalent of `/<[^>]+>/g`, which backtracks quadratically on unclosed `<`.
 */
function replaceTags(input: string): string {
  let output = "";
  let position = 0;
  while (position < input.length) {
    const open = input.indexOf("<", position);
    if (open === -1) break;
    const close = input.indexOf(">", open + 1);
    if (close === -1) break;
    if (close === open + 1) {
      output += input.slice(position, open + 1);
      position = open + 1;
      continue;
    }
    output += `${input.slice(position, open)} `;
    position = close + 1;
  }
  return output + input.slice(position);
}
const TITLE_PATTERN = /<title\b[^>]*>([\s\S]*?)<\/title>/i;

function decodeEntities(input: string): string {
  return input
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_match, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/g, "&");
}

/**
 * Reduce an HTML document to readable plain text.
 *
 * Drops script/style/nav/footer/svg/noscript/template/head blocks, comments and tags,
 * decodes entities and collapses whitespace.
 *
 * @param html - Raw HTML document.
 * @returns Clean text.
 */
export function htmlToCleanText(html: string): string {
  const stripped = replaceTags(
    html.replace(COMMENT_PATTERN, " ").replace(STRIP_BLOCK_PATTERN, " "),
  );
  return decodeEntities(stripped)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ ([.,;:!?)\]])/g, "$1")
    .replace(/([(\[]) /g, "$1")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractHtmlTitle(html: string): string | undefined {
  const match = TITLE_PATTERN.exec(html);
  if (!match?.[1]) return undefined;
  const title = decodeEntities(replaceTags(match[1])).replace(/\s+/g, " ").trim();
  return title || undefined;
}

function sanitizeId(id: string): string {
  const replaced = id.replace(/[^A-Za-z0-9._-]+/g, "-");
  let start = 0;
  let end = replaced.length;
  while (start < end && replaced[start] === "-") start++;
  while (end > start && replaced[end - 1] === "-") end--;
  const cleaned = replaced.slice(start, end).slice(0, 80);
  return cleaned || "source";
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

async function writeProof(
  candidate: SourceCandidate,
  cleanText: string,
  httpStatus: number,
  snapshotDir: string,
  authorityTier: SourceAuthorityTier,
  titleFallback: string,
): Promise<FetchedSourceProof> {
  const sha256 = createHash("sha256").update(cleanText, "utf8").digest("hex");
  const byteLength = Buffer.byteLength(cleanText, "utf8");
  await mkdir(snapshotDir, { recursive: true });
  const snapshotPath = join(snapshotDir, `${sanitizeId(candidate.id)}.txt`);
  await writeFile(snapshotPath, cleanText, "utf8");
  return FetchedSourceProofSchema.parse({
    id: candidate.id,
    url: candidate.url,
    canonicalUrl: candidate.canonicalUrl ?? candidate.url,
    title: candidate.title ?? titleFallback,
    publisher: candidate.publisher ?? hostnameOf(candidate.url),
    lang: candidate.lang ?? "und",
    authorityTier,
    httpStatus,
    fetchedAt: new Date().toISOString(),
    sha256,
    byteLength,
    tokenEstimate: Math.ceil(cleanText.length / 4),
    snapshotPath,
    discoveryTier: candidate.discoveryTier,
    discoveryProvider: candidate.discoveryProvider,
  });
}

/**
 * Fetch a candidate URL and archive its cleaned text as a proof snapshot.
 *
 * Only HTTP 200 responses are archived; any other status throws so the caller can skip
 * the source and record a warning.
 *
 * @param candidate - Discovery metadata for the URL.
 * @param options - Snapshot directory, optional fetch implementation and authority tier.
 * @returns Validated source proof with SHA-256, byte length and token estimate.
 * @throws When the URL is invalid, the HTTP status is not 200, or the page is empty.
 */
export async function fetchAndArchiveSource(
  candidate: SourceCandidate,
  options: FetchAndArchiveOptions,
): Promise<FetchedSourceProof> {
  if (!/^https?:\/\//i.test(candidate.url)) {
    throw new Error(`fetchAndArchiveSource: url must be http(s), got "${candidate.url}"`);
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(candidate.url, {
    headers: { "User-Agent": RESEARCH_USER_AGENT },
  });
  if (response.status !== 200) {
    throw new Error(`Source fetch failed: HTTP ${response.status} for ${candidate.url}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  const bodyText = await response.text();
  const looksHtml = contentType.toLowerCase().includes("html") || /^\s*<(!doctype|html)/i.test(bodyText);
  const cleanText = looksHtml ? htmlToCleanText(bodyText) : bodyText.trim();
  if (cleanText.length === 0) {
    throw new Error(`Source fetch returned empty content: ${candidate.url}`);
  }
  const titleFallback = looksHtml ? (extractHtmlTitle(bodyText) ?? "") : "";
  const authorityTier = options.authorityTier ?? candidate.authorityTier ?? "C";
  return writeProof(candidate, cleanText, 200, options.snapshotDir, authorityTier, titleFallback);
}

/**
 * Archive text that was already fetched by another provider (for example TinyFetch
 * markdown) as a proof snapshot.
 *
 * @param input - Candidate, clean text, snapshot directory and optional status/tier.
 * @returns Validated source proof.
 * @throws When the status is not 200 or the text is empty.
 */
export async function archiveSourceText(input: ArchiveTextInput): Promise<FetchedSourceProof> {
  const httpStatus = input.httpStatus ?? 200;
  if (httpStatus !== 200) {
    throw new Error(`archiveSourceText: only HTTP 200 is accepted, got ${httpStatus}`);
  }
  const cleanText = input.text.trim();
  if (cleanText.length === 0) {
    throw new Error(`archiveSourceText: empty text for ${input.candidate.url}`);
  }
  const authorityTier = input.authorityTier ?? input.candidate.authorityTier ?? "C";
  return writeProof(
    input.candidate,
    cleanText,
    httpStatus,
    input.snapshotDir,
    authorityTier,
    "",
  );
}
