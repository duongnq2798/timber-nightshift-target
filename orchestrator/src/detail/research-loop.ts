/**
 * Stage 6.5 -> Stage 0 targeted re-research loop.
 *
 * When `evaluateComponentCoverage` flags a component with `needs_research` (or attaches a
 * `ResearchGapRequest`), this loop re-runs Wikimedia Commons discovery with bilingual
 * queries for that single part, filters open-license high-resolution photos, skips
 * duplicates already in the monument's photo set, and downloads new photos with SHA-256
 * proofs. Hard-bounded to `maxRounds` per part at $0 cost.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isOpenPhotoLicense } from "../research/eval.js";
import { PhotoProofSchema, type PhotoProof } from "../research/types.js";
import { classifyPhotoAngle, fetchWikimediaPhotos } from "../research/wikimedia.js";
import { NOOP_TRACER, type TraceRecorder } from "../types.js";
import type { MonumentCoverageReport, ResearchGapRequest } from "./checklist.js";

export const DEFAULT_MAX_RERESEARCH_ROUNDS = 2;
export const DEFAULT_MAX_PHOTOS_PER_PART = 3;
export const DEFAULT_MIN_RESEARCH_PHOTO_WIDTH_PX = 800;

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MIME_TO_EXT: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/webp": "webp",
  "image/jpeg": "jpg",
};

/** A photo candidate returned by a targeted searcher before filtering/acquisition. */
export interface ResearchPhotoCandidate {
  title: string;
  url: string;
  width: number;
  height: number;
  mimeType: string;
  license: string;
  author?: string;
  description?: string;
  /** Pre-fetched bytes; when absent the candidate must carry a verified localPath. */
  bytes?: Uint8Array;
  localPath?: string;
  sha256?: string;
}

/** Options handed to a targeted photo searcher. */
export interface TargetedPhotoSearchOptions {
  outputDir: string;
  minWidthPx: number;
  limit: number;
}

/** Injectable photo searcher (defaults to Wikimedia Commons via `fetchWikimediaPhotos`). */
export type TargetedPhotoSearcher = (
  queries: readonly string[],
  options: TargetedPhotoSearchOptions,
) => Promise<ResearchPhotoCandidate[]>;

/** Options for {@link runTargetedPartResearch} and {@link runCoverageReResearchLoop}. */
export interface TargetedResearchOptions {
  repoRoot?: string;
  photosDir?: string;
  existingUrls?: readonly string[];
  dryRun?: boolean;
  maxPhotosPerPart?: number;
  maxRounds?: number;
  minWidthPx?: number;
  searchPhotos?: TargetedPhotoSearcher;
  tracer?: TraceRecorder;
}

/** Result of targeted re-research for one component. */
export interface TargetedResearchResult {
  monument: string;
  partId: string;
  queriesTried: string[];
  acquiredPhotos: PhotoProof[];
  resolved: boolean;
  roundsUsed: number;
  dryRun: boolean;
  costUsd: number;
}

/** Aggregate result of {@link runCoverageReResearchLoop}. */
export interface CoverageReResearchSummary {
  monument: string;
  gapsProcessed: number;
  results: TargetedResearchResult[];
  acquiredPhotos: PhotoProof[];
  resolvedPartIds: string[];
  unresolvedPartIds: string[];
  dryRun: boolean;
  costUsd: number;
}

function trimDashes(input: string, trimStart: boolean): string {
  let start = 0;
  let end = input.length;
  if (trimStart) {
    while (start < end && input[start] === "-") start++;
  }
  while (end > start && input[end - 1] === "-") end--;
  return input.slice(start, end);
}

function slugify(input: string, maxLength = 60): string {
  const dashed = input
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-");
  const slug = trimDashes(trimDashes(dashed, true).slice(0, maxLength), false);
  return slug || "photo";
}

function extensionFor(mimeType: string): string {
  return MIME_TO_EXT[mimeType] ?? "jpg";
}

function proofToCandidate(proof: PhotoProof): ResearchPhotoCandidate {
  return {
    title: proof.title,
    url: proof.url,
    width: proof.width,
    height: proof.height,
    mimeType: proof.mimeType,
    license: proof.license,
    author: proof.author,
    localPath: proof.localPath,
    sha256: proof.sha256,
  };
}

function defaultTargetedSearcher(
  queries: readonly string[],
  options: TargetedPhotoSearchOptions,
): Promise<ResearchPhotoCandidate[]> {
  return fetchWikimediaPhotos([...queries], {
    outputDir: options.outputDir,
    minWidthPx: options.minWidthPx,
    limit: options.limit,
  }).then((proofs) => proofs.map(proofToCandidate));
}

function resolvePhotosDir(gap: ResearchGapRequest, options: TargetedResearchOptions): string {
  if (options.photosDir !== undefined) return options.photosDir;
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  return path.join(repoRoot, "texture-pipeline", "SOURCES", gap.monument, "ref-photos");
}

function readManifestUrls(photosDir: string): string[] {
  const file = path.join(photosDir, "MANIFEST.json");
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { photos?: Array<{ url?: unknown }> };
    if (!Array.isArray(parsed.photos)) return [];
    return parsed.photos
      .map((photo) => photo.url)
      .filter((url): url is string => typeof url === "string");
  } catch {
    return [];
  }
}

function readExistingFilenames(photosDir: string): string[] {
  if (!existsSync(photosDir)) return [];
  try {
    return readdirSync(photosDir);
  } catch {
    return [];
  }
}

function isAcceptableCandidate(candidate: ResearchPhotoCandidate, minWidthPx: number): boolean {
  return (
    candidate.width >= minWidthPx &&
    ALLOWED_MIME_TYPES.has(candidate.mimeType) &&
    isOpenPhotoLicense(candidate.license)
  );
}

function isDuplicateCandidate(
  candidate: ResearchPhotoCandidate,
  knownUrls: ReadonlySet<string>,
  existingNames: readonly string[],
): boolean {
  if (knownUrls.has(candidate.url)) return true;
  const slug = slugify(candidate.title);
  return existingNames.some((name) => name.startsWith(`${slug}-`));
}

async function acquireCandidate(
  candidate: ResearchPhotoCandidate,
  photosDir: string,
): Promise<PhotoProof | undefined> {
  const slug = slugify(candidate.title);
  if (candidate.bytes !== undefined) {
    if (candidate.bytes.byteLength === 0) return undefined;
    const sha256 = createHash("sha256").update(candidate.bytes).digest("hex");
    const id = `${slug}-${sha256.slice(0, 8)}`;
    const filename = `${id}.${extensionFor(candidate.mimeType)}`;
    await mkdir(photosDir, { recursive: true });
    const localPath = path.join(photosDir, filename);
    await writeFile(localPath, candidate.bytes);
    return PhotoProofSchema.parse({
      id,
      title: candidate.title,
      url: candidate.url,
      localPath,
      angle: classifyPhotoAngle(candidate.title, candidate.description ?? "", ""),
      width: candidate.width,
      height: candidate.height,
      mimeType: candidate.mimeType,
      license: candidate.license,
      author: candidate.author ?? "Unknown",
      sha256,
    });
  }
  if (candidate.localPath === undefined || candidate.sha256 === undefined) return undefined;
  if (!existsSync(candidate.localPath)) return undefined;
  const bytes = readFileSync(candidate.localPath);
  const actualSha = createHash("sha256").update(bytes).digest("hex");
  if (actualSha !== candidate.sha256) return undefined;
  const id = `${slug}-${actualSha.slice(0, 8)}`;
  return PhotoProofSchema.parse({
    id,
    title: candidate.title,
    url: candidate.url,
    localPath: candidate.localPath,
    angle: classifyPhotoAngle(candidate.title, candidate.description ?? "", ""),
    width: candidate.width,
    height: candidate.height,
    mimeType: candidate.mimeType,
    license: candidate.license,
    author: candidate.author ?? "Unknown",
    sha256: actualSha,
  });
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer (got ${value})`);
  }
  return value;
}

async function executeTargetedResearch(
  gap: ResearchGapRequest,
  options: TargetedResearchOptions,
): Promise<TargetedResearchResult> {
  const dryRun = options.dryRun === true;
  const maxRounds = positiveInteger(options.maxRounds, DEFAULT_MAX_RERESEARCH_ROUNDS, "maxRounds");
  const maxPhotosPerPart = positiveInteger(
    options.maxPhotosPerPart,
    DEFAULT_MAX_PHOTOS_PER_PART,
    "maxPhotosPerPart",
  );
  const minWidthPx = positiveInteger(
    options.minWidthPx,
    DEFAULT_MIN_RESEARCH_PHOTO_WIDTH_PX,
    "minWidthPx",
  );
  const queries = [...gap.queriesVi, ...gap.queriesEn]
    .map((query) => query.trim())
    .filter((query) => query.length > 0);
  const queriesTried: string[] = [...new Set(queries)];

  if (dryRun) {
    return {
      monument: gap.monument,
      partId: gap.partId,
      queriesTried,
      acquiredPhotos: [],
      resolved: false,
      roundsUsed: 0,
      dryRun: true,
      costUsd: 0,
    };
  }

  const photosDir = resolvePhotosDir(gap, options);
  const knownUrls = new Set<string>([
    ...(options.existingUrls ?? []),
    ...readManifestUrls(photosDir),
  ]);
  const existingNames = readExistingFilenames(photosDir);
  const searcher = options.searchPhotos ?? defaultTargetedSearcher;
  const acquiredPhotos: PhotoProof[] = [];
  let roundsUsed = 0;

  for (let round = 0; round < maxRounds && acquiredPhotos.length < maxPhotosPerPart; round += 1) {
    roundsUsed = round + 1;
    const candidates = await searcher(queries, {
      outputDir: photosDir,
      minWidthPx,
      limit: maxPhotosPerPart,
    });
    let addedThisRound = 0;
    for (const candidate of candidates) {
      if (acquiredPhotos.length >= maxPhotosPerPart) break;
      if (!isAcceptableCandidate(candidate, minWidthPx)) continue;
      if (isDuplicateCandidate(candidate, knownUrls, existingNames)) continue;
      const proof = await acquireCandidate(candidate, photosDir);
      if (proof === undefined) continue;
      acquiredPhotos.push(proof);
      knownUrls.add(candidate.url);
      existingNames.push(path.basename(proof.localPath));
      addedThisRound += 1;
    }
    if (addedThisRound === 0) break;
  }

  return {
    monument: gap.monument,
    partId: gap.partId,
    queriesTried,
    acquiredPhotos,
    resolved: acquiredPhotos.length > 0,
    roundsUsed,
    dryRun: false,
    costUsd: 0,
  };
}

/**
 * Re-run targeted Stage 0 photo research for one component research gap.
 *
 * @param gap - The research gap request emitted by the checklist.
 * @param options - Output dir, dedup URLs, dry-run, round/photo caps, injectable searcher.
 * @returns Queries tried, acquired photos, resolution status and rounds used at $0.
 */
export async function runTargetedPartResearch(
  gap: ResearchGapRequest,
  options: TargetedResearchOptions = {},
): Promise<TargetedResearchResult> {
  const tracer = options.tracer ?? NOOP_TRACER;
  return await tracer.withToolSpan(
    "detail.targeted_research",
    { monument: gap.monument, partId: gap.partId },
    async () => {
      const result = await executeTargetedResearch(gap, options);
      return { result, passed: result.resolved };
    },
  );
}

/**
 * Run targeted re-research for every research gap on a monument coverage report.
 *
 * @param report - Coverage report whose `researchGaps` should be addressed.
 * @param options - Shared research options (`dryRun` respected).
 * @returns Aggregated per-gap results and totals at $0.
 */
export async function runCoverageReResearchLoop(
  report: MonumentCoverageReport,
  options: TargetedResearchOptions = {},
): Promise<CoverageReResearchSummary> {
  const results: TargetedResearchResult[] = [];
  const acquiredPhotos: PhotoProof[] = [];
  const resolvedPartIds: string[] = [];
  const unresolvedPartIds: string[] = [];
  const existingUrls = new Set<string>(options.existingUrls ?? []);

  for (const gap of report.researchGaps) {
    const result = await runTargetedPartResearch(gap, {
      ...options,
      existingUrls: [...existingUrls],
    });
    results.push(result);
    for (const photo of result.acquiredPhotos) {
      acquiredPhotos.push(photo);
      existingUrls.add(photo.url);
    }
    if (result.resolved) resolvedPartIds.push(gap.partId);
    else unresolvedPartIds.push(gap.partId);
  }

  return {
    monument: report.monument,
    gapsProcessed: report.researchGaps.length,
    results,
    acquiredPhotos,
    resolvedPartIds,
    unresolvedPartIds,
    dryRun: options.dryRun === true,
    costUsd: 0,
  };
}
