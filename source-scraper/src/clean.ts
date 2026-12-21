import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { load } from "cheerio";
import {
  chunksPath,
  isMainModule,
  localDir,
  parseCliArgs,
  rawDir,
  workDir,
} from "./paths";

export type Chunk = {
  sourceId: string;
  chunkIndex: number;
  text: string;
};

export type ChunkOptions = {
  minChars?: number;
  maxChars?: number;
  overlap?: number;
};

export type StrippedHtml = {
  title: string;
  text: string;
};

const DEFAULT_MIN_CHARS = 800;
const DEFAULT_MAX_CHARS = 1200;
const DEFAULT_OVERLAP = 120;

const NOISE_SELECTORS = [
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "svg",
  "canvas",
  "nav",
  "footer",
  "header",
  "aside",
  "form",
  "button",
  "[role='navigation']",
  "[role='banner']",
  "[role='contentinfo']",
  "[role='complementary']",
  ".advert",
  ".advertisement",
  ".ads",
  ".ad",
  ".adsbygoogle",
  ".banner",
  ".popup",
  ".modal",
  ".cookie",
  ".cookies",
  ".social",
  ".share",
  ".sharing",
  ".related",
  ".comments",
  ".comment-list",
  ".newsletter",
  ".subscribe",
  ".sidebar",
  "[class*='advert']",
  "[id*='advert']",
  "[class*='banner']",
  "[id*='banner']",
];

const BLOCK_SELECTORS =
  "br, p, div, section, article, li, h1, h2, h3, h4, h5, h6, tr, blockquote, figcaption";

export function normalizeNfc(text: string): string {
  return text.normalize("NFC");
}

/**
 * Normalize Vietnamese text: NFC, collapse horizontal whitespace, trim each
 * line, and collapse runs of blank lines into a single paragraph break.
 */
export function normalizeText(text: string): string {
  const lines = normalizeNfc(text)
    .replace(/\r\n?/g, "\n")
    .replace(/[\t\f\v\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ")
    .split("\n")
    .map((line) => line.replace(/ {2,}/g, " ").trim());

  const collapsed: string[] = [];
  for (const line of lines) {
    if (line === "") {
      if (collapsed.length === 0) continue;
      if (collapsed[collapsed.length - 1] === "") continue;
      collapsed.push("");
    } else {
      collapsed.push(line);
    }
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === "") {
    collapsed.pop();
  }

  return collapsed.join("\n");
}

function cleanTitle(rawTitle: string): string {
  const normalized = normalizeText(rawTitle);
  if (!normalized) return "";
  let end = normalized.length;
  for (let i = normalized.indexOf("|"); i !== -1; i = normalized.indexOf("|", i + 1)) {
    if (i > 0 && /\s/.test(normalized[i - 1]) && /\s/.test(normalized[i + 1] ?? "")) {
      end = i;
      break;
    }
  }
  return normalized.slice(0, end).trim();
}

/**
 * Strip scripts, navigation, ads and chrome from an HTML page and keep the
 * main article text. Falls back to `<h1>`, then `<title>`, then `fallbackTitle`.
 */
export function stripHtml(
  html: string,
  fallbackTitle?: string,
): StrippedHtml {
  const $ = load(html);

  const fallback = fallbackTitle ? normalizeText(fallbackTitle) : "";
  const documentTitle = cleanTitle($("title").first().text());

  for (const selector of NOISE_SELECTORS) {
    $(selector).remove();
  }

  const headingTitle = normalizeText($("h1").first().text());
  const title = headingTitle || documentTitle || fallback;

  let root = $("body");
  let bestLength = -1;
  $("article, main, [role='main']").each((_, element) => {
    const candidate = $(element);
    const length = normalizeText(candidate.text()).length;
    if (length > bestLength) {
      bestLength = length;
      root = candidate;
    }
  });

  // Ignore tiny article wrappers (e.g. teaser cards) in favour of the body.
  if (bestLength < 200) {
    root = $("body");
  }

  root.find("br").replaceWith("\n");
  root.find(BLOCK_SELECTORS).each((_, element) => {
    $(element).after("\n");
  });

  const bodyText = normalizeText(root.text());
  const text = bodyText || title || fallback;

  return { title, text };
}

function findBreakPoint(
  text: string,
  start: number,
  end: number,
  minChars: number,
): number {
  const window = text.slice(start, end);
  const minIndex = Math.max(1, Math.min(minChars, window.length - 1));
  const patterns = [
    /\n/g,
    /[.!?…]["'”’)\]]*\s/g,
    /[;:,]\s/g,
    /\s/g,
  ];

  for (const pattern of patterns) {
    let last = -1;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(window)) !== null) {
      const boundary = match.index + match[0].length;
      if (boundary >= minIndex && boundary < window.length) {
        last = boundary;
      }
    }
    if (last > 0) return start + last;
  }

  return end;
}

/**
 * Split normalized text into ~800-1200 character chunks with a small overlap.
 */
export function chunkText(
  text: string,
  options: ChunkOptions = {},
): string[] {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const minChars = Math.min(
    options.minChars ?? DEFAULT_MIN_CHARS,
    Math.floor(maxChars * 0.8),
  );
  const overlap = Math.min(
    options.overlap ?? DEFAULT_OVERLAP,
    Math.floor(maxChars / 4),
  );

  const normalized = normalizeText(text);
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const chunks: string[] = [];
  let start = 0;

  while (start < normalized.length) {
    let end = Math.min(start + maxChars, normalized.length);
    if (end < normalized.length) {
      end = findBreakPoint(normalized, start, end, minChars);
    }

    const piece = normalized.slice(start, end).trim();
    if (piece) chunks.push(piece);

    if (end >= normalized.length) break;

    let nextStart = end - overlap;
    if (nextStart <= start) nextStart = end;
    // Avoid starting the next chunk on whitespace.
    while (nextStart < normalized.length && /\s/.test(normalized[nextStart])) {
      nextStart += 1;
    }
    if (nextStart >= normalized.length) break;
    start = nextStart;
  }

  return chunks;
}

export function chunkSource(
  sourceId: string,
  text: string,
  options: ChunkOptions = {},
): Chunk[] {
  return chunkText(normalizeNfc(text), options).map((chunk, chunkIndex) => ({
    sourceId,
    chunkIndex,
    text: chunk,
  }));
}

async function listFiles(dir: string, extensions: RegExp): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && extensions.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

export async function cleanMonument(
  monument: string,
  options: ChunkOptions & { force?: boolean } = {},
): Promise<Chunk[]> {
  const raw = rawDir(monument);
  const local = localDir(monument);
  const sourceExtensions = /\.(md|txt|html?)$/i;

  let baseDir = raw;
  let files = await listFiles(raw, sourceExtensions);
  if (files.length === 0) {
    baseDir = local;
    files = await listFiles(local, sourceExtensions);
  }
  if (files.length === 0) {
    throw new Error(
      `No raw sources found for ${monument}. Run: make crawl MONUMENT=${monument}`,
    );
  }

  const chunks: Chunk[] = [];
  for (const file of files) {
    const sourceId = file.replace(sourceExtensions, "");
    const rawContent = await readFile(path.join(baseDir, file), "utf8");
    const text = /\.html?$/i.test(file)
      ? stripHtml(rawContent).text
      : normalizeText(rawContent);
    const sourceChunks = chunkSource(sourceId, text, options);
    chunks.push(...sourceChunks);
  }

  await mkdir(workDir(monument), { recursive: true });
  const lines = chunks.map((chunk) => JSON.stringify(chunk));
  await writeFile(
    chunksPath(monument),
    lines.length > 0 ? `${lines.join("\n")}\n` : "",
    "utf8",
  );

  console.log(
    `[clean] ${monument}: wrote ${chunks.length} chunk(s) from ${files.length} source(s) to work/${monument}/chunks.jsonl`,
  );
  return chunks;
}

async function main(): Promise<void> {
  const options = parseCliArgs();
  if (options.help) {
    console.log("Usage: tsx src/clean.ts --monument <id>");
    return;
  }
  await cleanMonument(options.monument, { force: options.force });
}

if (isMainModule(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(
      `[clean] ERROR: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
}
