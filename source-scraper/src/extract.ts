import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { normalizeNfc, type Chunk } from "./clean";
import { loadSourceConfig } from "./crawl";
import {
  callNexusJson,
  NEXUS_MODEL,
  type NexusUsage,
} from "./nexus";
import {
  extractedPath,
  isMainModule,
  parseCliArgs,
  sourcesDir,
  workDir,
} from "./paths";
import {
  TargetParamsSchema,
  type Bilingual,
  type EvidenceQuote,
  type ExtractedParam,
  type Source,
  type TargetParam,
} from "./schema";

export type ExtractedFile = {
  monument: { id: string; name: Bilingual };
  model: string;
  generatedAt: string;
  latencyMs: number;
  usage: NexusUsage;
  params: Record<string, ExtractedParam>;
};

const DEFAULT_ESTIMATE_NOTE_VI =
  "Chưa tìm thấy số đo trong văn bản nguồn đã crawl; giá trị là ước lượng cần kiểm chứng.";
const DEFAULT_ESTIMATE_NOTE_EN =
  "No measured value was found in the crawled source text; this value is an estimate that needs verification.";

const RELEVANT_PATTERN =
  /(\d|mét|metre|meter|cm|mm|thước|tầng|lầu|mái|cột|bậc|cánh|đao|ngói|nền|hồ|cao|rộng|dài|vuông|gian|kích thước|đường kính|diện tích|height|width|diameter|square|side|roof|pillar|column|step|pond|storey|storeys|window)/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function inferUnit(key: string): "m" | "count" {
  return /(count|blocks|columns|slopes|cornerCount|pillars|storeys|roofs|windows)$/i.test(
    key,
  )
    ? "count"
    : "m";
}

export async function loadTargetParams(
  monument: string,
): Promise<TargetParam[]> {
  const file = path.join(sourcesDir(monument), "target-params.json");
  const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
  const rawList = Array.isArray(parsed)
    ? parsed
    : asRecord(parsed)?.params;
  if (!Array.isArray(rawList)) {
    throw new Error(
      `Invalid ${file}: expected an array of target params or { "params": [...] }`,
    );
  }

  const normalized = rawList.map((item) =>
    typeof item === "string"
      ? { key: item, unit: inferUnit(item) }
      : item,
  );

  const result = TargetParamsSchema.safeParse(normalized);
  if (!result.success) {
    const issues = result.error.issues
      .map(
        (issue) =>
          `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`,
      )
      .join("; ");
    throw new Error(`Invalid ${file}: ${issues}`);
  }
  return result.data;
}

export async function readChunks(monument: string): Promise<Chunk[]> {
  const raw = await readFile(
    path.join(workDir(monument), "chunks.jsonl"),
    "utf8",
  );
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Chunk);
}

export function normalizeForMatch(text: string): string {
  return normalizeNfc(text).replace(/\s+/g, " ").trim().toLowerCase();
}

export function quoteExistsInChunks(
  quote: string,
  sourceId: string,
  chunks: Chunk[],
): boolean {
  const needle = normalizeForMatch(quote);
  if (!needle) return false;
  return chunks.some(
    (chunk) =>
      chunk.sourceId === sourceId &&
      normalizeForMatch(chunk.text).includes(needle),
  );
}

export function selectRelevantChunks(
  chunks: Chunk[],
  options: { maxChars?: number; maxChunks?: number } = {},
): Chunk[] {
  const maxChars = options.maxChars ?? 120_000;
  const maxChunks = options.maxChunks ?? 80;

  const scored = chunks
    .map((chunk, index) => {
      let score = 0;
      if (/\d/.test(chunk.text)) score += 2;
      const matches = chunk.text.match(new RegExp(RELEVANT_PATTERN.source, "gi"));
      if (matches) score += Math.min(matches.length, 5);
      if (score > 0) score += 1;
      return { chunk, index, score };
    })
    .filter((entry) => entry.score > 0);

  const pool =
    scored.length > 0
      ? scored
      : chunks.map((chunk, index) => ({ chunk, index, score: 1 }));

  const ranked = [...pool].sort(
    (a, b) => b.score - a.score || a.index - b.index,
  );
  const chosen: Array<{ chunk: Chunk; index: number }> = [];
  let chars = 0;

  for (const entry of ranked) {
    if (chosen.length >= maxChunks) break;
    if (chosen.length > 0 && chars + entry.chunk.text.length > maxChars) {
      continue;
    }
    chosen.push(entry);
    chars += entry.chunk.text.length;
  }

  chosen.sort((a, b) => a.index - b.index);
  return chosen.map((entry) => entry.chunk);
}

export function buildExtractPrompt(input: {
  monument: { id: string; name: Bilingual };
  targetParams: TargetParam[];
  sources: Source[];
  chunks: Chunk[];
}): { system: string; user: string } {
  const system = [
    "You extract architectural measurements from Vietnamese heritage source text for the Timber project.",
    "Follow the Evidence-First Contract strictly:",
    '1. Only use status "sourced" when at least one provided chunk contains a verbatim quote with the numeric value. Copy the quote exactly (same words, numbers and punctuation) into evidenceQuotes.',
    '2. If no chunk supports a measurement, use status "estimated", give your best proportional estimate, and write a bilingual note { "vi": ..., "en": ... } explaining why it is estimated.',
    "3. Every sourceId must be one of the provided source ids. Every parameter must have at least one sourceId.",
    "4. Use the target unit exactly as listed. Return numbers, not strings, for value.",
    "5. Return ONLY valid JSON matching the requested shape, with no markdown fences or commentary.",
  ].join("\n");

  const sourceLines = input.sources
    .map(
      (source) =>
        `- ${source.id} | ${source.title} | ${source.publisher}${source.date ? ` | ${source.date}` : ""}`,
    )
    .join("\n");
  const paramLines = input.targetParams
    .map(
      (param) =>
        `- ${param.key} (unit: ${param.unit})${param.description ? `: ${param.description}` : ""}`,
    )
    .join("\n");
  const chunkText = input.chunks
    .map(
      (chunk) =>
        `[sourceId=${chunk.sourceId} chunk=${chunk.chunkIndex}]\n${chunk.text}`,
    )
    .join("\n\n---\n\n");

  const user = [
    `Monument: ${input.monument.name.vi} / ${input.monument.name.en} (id: ${input.monument.id})`,
    "",
    "Target parameters:",
    paramLines,
    "",
    "Available sources:",
    sourceLines,
    "",
    "Source chunks (use only these; quote verbatim):",
    chunkText,
    "",
    "Return JSON in exactly this shape:",
    '{ "params": { "<key>": { "value": 0, "unit": "m", "sourceIds": ["<sourceId>"], "status": "sourced", "note": { "vi": "...", "en": "..." }, "evidenceQuotes": [{ "sourceId": "<sourceId>", "quote": "<verbatim quote containing the number>" }] } } }',
    'For estimated parameters, include note { "vi": "...", "en": "..." }. Omit note when not needed.',
  ].join("\n");

  return { system, user };
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const normalized = value.trim().replace(",", ".").replace(/[^\d.+-]/g, "");
    if (!normalized) return undefined;
    const parsed = Number(normalized);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function toBilingualNote(
  value: unknown,
): Partial<Bilingual> | undefined {
  const obj = asRecord(value);
  if (obj) {
    return {
      ...(typeof obj.vi === "string" ? { vi: obj.vi } : {}),
      ...(typeof obj.en === "string" ? { en: obj.en } : {}),
    };
  }
  if (typeof value === "string" && value.trim()) {
    return { vi: value.trim(), en: value.trim() };
  }
  return undefined;
}

function ensureBilingualNote(
  note: Partial<Bilingual> | undefined,
  fallbackVi: string,
  fallbackEn: string,
): Bilingual {
  const vi = note?.vi?.trim();
  const en = note?.en?.trim();
  return { vi: vi || fallbackVi, en: en || fallbackEn };
}

const QUOTE_CHARS = new Set(["\"", "'", "“", "”", "‘", "’"]);

function cleanQuote(quote: string): string {
  const trimmed = quote.trim();
  let start = 0;
  let end = trimmed.length;
  while (start < end && QUOTE_CHARS.has(trimmed[start])) start += 1;
  while (end > start && QUOTE_CHARS.has(trimmed[end - 1])) end -= 1;
  return trimmed.slice(start, end).trim();
}

export function normalizeExtractedParam(args: {
  target: TargetParam;
  raw: unknown;
  knownSourceIds: ReadonlySet<string>;
  fallbackSourceId: string;
  chunks: Chunk[];
}): ExtractedParam {
  const { target, raw, knownSourceIds, fallbackSourceId, chunks } = args;
  const obj = asRecord(raw) ?? {};
  const value = toNumber(obj.value);
  const requestedStatus: "sourced" | "estimated" =
    obj.status === "sourced" ? "sourced" : "estimated";
  const rawNote = toBilingualNote(obj.note);

  const rawSourceIds = Array.isArray(obj.sourceIds)
    ? obj.sourceIds
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim())
        .filter(Boolean)
    : [];
  const validSourceIds = uniqueStrings(
    rawSourceIds.filter((id) => knownSourceIds.has(id)),
  );

  const rawQuotes = Array.isArray(obj.evidenceQuotes)
    ? obj.evidenceQuotes
    : [];
  const verifiedQuotes: EvidenceQuote[] = [];
  for (const item of rawQuotes) {
    const quoteObj = asRecord(item);
    if (!quoteObj) continue;
    const sourceId =
      typeof quoteObj.sourceId === "string" ? quoteObj.sourceId.trim() : "";
    const quote =
      typeof quoteObj.quote === "string" ? cleanQuote(quoteObj.quote) : "";
    if (!sourceId || !quote || !knownSourceIds.has(sourceId)) continue;
    if (quoteExistsInChunks(quote, sourceId, chunks)) {
      verifiedQuotes.push({ sourceId, quote });
    }
  }

  const numericQuotes = verifiedQuotes.filter((quote) => /\d/.test(quote.quote));
  let status: "sourced" | "estimated" = requestedStatus;
  let downgraded = false;

  if (status === "sourced" && (value === undefined || numericQuotes.length === 0)) {
    status = "estimated";
    downgraded = true;
  }

  let note: Bilingual | undefined;
  if (status === "estimated") {
    if (downgraded) {
      note = {
        vi: "Không tìm thấy câu trích dẫn xác thực trong văn bản nguồn đã crawl; giá trị được giữ ở mức ước lượng và cần kiểm chứng.",
        en: "No verified evidence quote was found in the crawled source text; this value remains an estimate and needs verification.",
      };
    } else {
      note = ensureBilingualNote(
        rawNote,
        DEFAULT_ESTIMATE_NOTE_VI,
        DEFAULT_ESTIMATE_NOTE_EN,
      );
    }
  }

  let sourceIds: string[];
  if (status === "sourced") {
    const quoteSourceIds = uniqueStrings(
      numericQuotes.map((quote) => quote.sourceId),
    );
    sourceIds = uniqueStrings([...quoteSourceIds, ...validSourceIds]);
  } else {
    sourceIds = uniqueStrings([
      ...validSourceIds,
      ...verifiedQuotes.map((quote) => quote.sourceId),
    ]);
    if (sourceIds.length === 0) sourceIds = [fallbackSourceId];
  }

  const result: ExtractedParam = {
    value: value ?? 0,
    unit: target.unit,
    sourceIds,
    status,
    evidenceQuotes: verifiedQuotes,
  };
  if (status === "estimated" && note) result.note = note;
  return result;
}

function extractRawParamsMap(data: unknown): Record<string, unknown> {
  const obj = asRecord(data);
  if (!obj) return {};
  const nested = asRecord(obj.params);
  return nested ?? obj;
}

export async function extractMonument(
  monument: string,
  options: { sample?: number } = {},
): Promise<ExtractedFile> {
  const config = await loadSourceConfig(monument);
  const allTargets = await loadTargetParams(monument);
  const targets =
    options.sample && options.sample > 0
      ? allTargets.slice(0, options.sample)
      : allTargets;

  const chunks = await readChunks(monument);
  if (chunks.length === 0) {
    throw new Error(
      `No chunks found for ${monument}. Run: make clean-text MONUMENT=${monument}`,
    );
  }

  const selectedChunks = selectRelevantChunks(chunks);
  const { system, user } = buildExtractPrompt({
    monument: config.monument,
    targetParams: targets,
    sources: config.sources,
    chunks: selectedChunks,
  });

  const result = await callNexusJson<unknown>({
    system,
    user,
    label: `extract ${targets.length} params`,
  });

  const rawParams = extractRawParamsMap(result.data);
  const knownSourceIds = new Set(config.sources.map((source) => source.id));
  const fallbackSourceId = config.sources[0]?.id;
  if (!fallbackSourceId) {
    throw new Error(`No sources configured for ${monument}`);
  }

  const params: Record<string, ExtractedParam> = {};
  for (const target of targets) {
    const raw = rawParams[target.key];
    if (raw === undefined) {
      console.warn(
        `[extract] missing param ${target.key}; writing estimated placeholder`,
      );
    }
    params[target.key] = normalizeExtractedParam({
      target,
      raw,
      knownSourceIds,
      fallbackSourceId,
      chunks,
    });
  }

  const extracted: ExtractedFile = {
    monument: config.monument,
    model: NEXUS_MODEL,
    generatedAt: new Date().toISOString(),
    latencyMs: result.latencyMs,
    usage: result.usage,
    params,
  };

  await mkdir(workDir(monument), { recursive: true });
  await writeFile(
    extractedPath(monument),
    `${JSON.stringify(extracted, null, 2)}\n`,
    "utf8",
  );

  console.log(
    `[Nexus auto] extracted ${targets.length} params in ${(result.latencyMs / 1000).toFixed(2)}s (prompt: ${result.usage.promptTokens} tok, completion: ${result.usage.completionTokens} tok)`,
  );
  return extracted;
}

async function main(): Promise<void> {
  const options = parseCliArgs();
  if (options.help) {
    console.log(
      "Usage: tsx src/extract.ts --monument <id> [--sample N]",
    );
    return;
  }
  await extractMonument(options.monument, { sample: options.sample });
}

if (isMainModule(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(
      `[extract] ERROR: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
}
