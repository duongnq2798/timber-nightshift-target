/**
 * Production wiring of Stage 0 research: the Worker A tiered discovery router, the
 * Worker B pipeline and the Worker C judge + 7-gate eval, joined behind the injectable
 * `DiscoveryRunner` / `EvalRunner` boundaries of `runStage0Research`.
 */
import { readdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { NOOP_TRACER, type TraceRecorder } from "../types.js";
import type { SourceWithText } from "./authority.js";
import { CHUA_MOT_COT_GOLDEN_PARAMS, evaluateResearchBundle, type GoldenParamSpec } from "./eval.js";
import { fetchAndArchiveSource, type FetchLike } from "./fetch-proof.js";
import { runResearchJudge, type SourceExcerpt } from "./judge.js";
import {
  CURATED_PROVIDER,
  runStage0Research,
  type DiscoveryOutput,
  type DiscoveryRunner,
  type EvalRunner,
  type RejectedSource,
  type Stage0ResearchResult,
} from "./pipeline.js";
import { createFireworksLlmClient } from "./planner.js";
import { createFireworksVisionClient, reviewPhotos, type VisionClient } from "./photo-review.js";
import { mentionsAnyTerm } from "./relevance.js";
import { runTieredDiscovery } from "./router.js";
import { findCommonsCategories } from "./wikidata.js";
import { WIKIMEDIA_USER_AGENT } from "./wikimedia.js";
import type {
  FetchedSourceProof,
  PhotoProof,
  ResearchLlmClient,
  ResearchMode,
} from "./types.js";

const MAX_QUERIES = 6;
/** Photos downloaded before the VLM review drops off-subject ones. */
const PHOTO_DOWNLOAD_LIMIT = 10;
/** Snapshots longer than this are focused on the passages that name the monument. */
export const FOCUS_THRESHOLD_CHARS = 12_000;
const GENERATED_SNAPSHOT_PATTERN = /\.txt$/u;
const GENERATED_PHOTO_PATTERN = /\.(jpe?g|png|webp)$/iu;
const SOURCE_SKIPPED_PATTERN = /^Source skipped \((\S+)\): (.+)$/u;
const HTTP_STATUS_PATTERN = /HTTP (\d{3})/u;

/** Golden benchmarks keyed by monument slug; monuments without one skip gate G6. */
const GOLDEN_PARAMS_BY_MONUMENT: Readonly<Record<string, readonly GoldenParamSpec[]>> = {
  "chua-mot-cot": CHUA_MOT_COT_GOLDEN_PARAMS,
};

/** Options for {@link runResearchOnly}. */
export interface ResearchOnlyOptions {
  monument: string;
  nameVi: string;
  nameEn: string;
  mode: ResearchMode;
  approveDeepResearch: boolean;
  repoRoot: string;
  tracer?: TraceRecorder;
  llmClient?: ResearchLlmClient;
  vision?: VisionClient;
  fetchImpl?: FetchLike;
}

/** Directories one monument's research run writes into. */
export interface ResearchDirs {
  snapshotDir: string;
  photoDir: string;
  sourcesYaml: string;
}

/**
 * Resolve the snapshot, photo and sources.yaml locations of one monument.
 *
 * @param repoRoot - Absolute repository root.
 * @param slug - Monument slug.
 * @returns Absolute paths.
 */
export function researchDirs(repoRoot: string, slug: string): ResearchDirs {
  const sourceDir = path.join(repoRoot, "source-scraper", "SOURCES", slug);
  return {
    snapshotDir: path.join(sourceDir, "snapshots"),
    photoDir: path.join(repoRoot, "texture-pipeline", "SOURCES", slug, "ref-photos"),
    sourcesYaml: path.join(sourceDir, "sources.yaml"),
  };
}

/**
 * Turn an absolute path inside the repo into a POSIX repo-relative path, so committed
 * artifacts never carry a machine-specific prefix.
 *
 * @param repoRoot - Absolute repository root.
 * @param target - Absolute or already relative path.
 * @returns Repo-relative path with forward slashes.
 * @throws When an absolute path lies outside the repository.
 */
export function toRepoRelative(repoRoot: string, target: string): string {
  if (!path.isAbsolute(target)) return target.split(path.sep).join("/");
  const relative = path.relative(repoRoot, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Artifact path ${target} is outside the repository root ${repoRoot}`);
  }
  return relative.split(path.sep).join("/");
}

/** A hand-curated sources.yaml entry used as a Tier 0 seed. */
export interface CuratedSource {
  id: string;
  url: string;
  title?: string;
  publisher?: string;
  lang?: string;
}

/**
 * Language of a curated source: its `lang:` field, else the Wikipedia subdomain, else
 * `und`.
 *
 * @param entry - Curated entry.
 * @returns BCP 47 language tag or `und`.
 */
export function curatedLang(entry: CuratedSource): string {
  if (entry.lang) return entry.lang;
  const match = /^https?:\/\/([a-z]{2,3})\.wikipedia\.org\//u.exec(entry.url);
  return match?.[1] ?? "und";
}

/**
 * Read the hand-curated entries of an existing sources.yaml: entries without a
 * `discovery_provider`, or ones an earlier run already seeded from this file. Each is
 * re-fetched as a Tier 0 seed so it is re-verified live on every run. Entries the router
 * discovered are left out: the router finds them again, and an entry it no longer
 * accepts (off-topic, dead) must not come back as a seed.
 *
 * @param yaml - sources.yaml text.
 * @returns Curated entries with id, url and optional title/publisher, in file order.
 */
export function parseCuratedSources(
  yaml: string,
): CuratedSource[] {
  const entries: CuratedSource[] = [];
  let current: Record<string, string> | undefined;
  const flush = (): void => {
    const provider = current?.["discovery_provider"];
    const curated = provider === undefined || provider === CURATED_PROVIDER;
    if (current?.["id"] && current["url"] && curated) {
      entries.push({
        id: current["id"],
        url: current["url"],
        ...(current["title"] ? { title: current["title"] } : {}),
        ...(current["publisher"] ? { publisher: current["publisher"] } : {}),
        ...(current["lang"] ? { lang: current["lang"] } : {}),
      });
    }
  };
  for (const line of yaml.split(/\r?\n/u)) {
    const match = /^\s{2}(-\s)?\s*([a-z_]+):\s*(?:(\S.*))?$/u.exec(line);
    if (!match) continue;
    const [, dash, key, value] = match as unknown as [string, string | undefined, string, string | undefined];
    const rawValue = value ?? "";
    if (dash) {
      flush();
      current = {};
    }
    if (current) current[key] = unquote(rawValue);
  }
  flush();
  return entries;
}

/**
 * Read `monument.name.vi` / `monument.name.en` from a sources.yaml file.
 *
 * @param sourcesYamlPath - Path to sources.yaml.
 * @returns The names found; an empty object when the file is missing.
 */
export async function readMonumentNames(
  sourcesYamlPath: string,
): Promise<{ vi?: string; en?: string }> {
  let yaml: string;
  try {
    yaml = await readFile(sourcesYamlPath, "utf8");
  } catch {
    return {};
  }
  const vi = /^ {4}vi:\s*(\S.*)$/mu.exec(yaml)?.[1];
  const en = /^ {4}en:\s*(\S.*)$/mu.exec(yaml)?.[1];
  return {
    ...(vi ? { vi: unquote(vi) } : {}),
    ...(en ? { en: unquote(en) } : {}),
  };
}

/**
 * Read one YAML scalar as written by hand or by the pipeline: double-quoted (JSON
 * escapes), single-quoted ('' escapes) or plain, with a trailing ` # comment` removed
 * from plain values.
 *
 * @param value - Text after `key:`.
 * @returns The scalar value.
 */
export function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"')) {
    const end = trimmed.lastIndexOf('"');
    const quoted = end > 0 ? trimmed.slice(0, end + 1) : trimmed;
    try {
      return JSON.parse(quoted) as string;
    } catch {
      return quoted.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'")) {
    const end = trimmed.lastIndexOf("'");
    return (end > 0 ? trimmed.slice(1, end) : trimmed.slice(1)).replace(/''/gu, "'");
  }
  return trimmed.replace(/\s#.*$/u, "").trim();
}

/**
 * Convert router warnings of the form `Source skipped (<url>): <reason>` into rejected
 * source records for PROVENANCE.json.
 *
 * @param warnings - Router warnings.
 * @returns Rejected sources with the HTTP status when the reason names one.
 */
export function rejectedFromWarnings(warnings: readonly string[]): RejectedSource[] {
  const rejected: RejectedSource[] = [];
  for (const warning of warnings) {
    const match = SOURCE_SKIPPED_PATTERN.exec(warning);
    if (!match) continue;
    const [, url, reason] = match as unknown as [string, string, string];
    const status = HTTP_STATUS_PATTERN.exec(reason)?.[1];
    rejected.push({ url, reason, ...(status ? { httpStatus: Number(status) } : {}) });
  }
  return rejected;
}

/**
 * Build the discovery query list: the monument names first, then the planner queries.
 *
 * @param nameVi - Vietnamese name.
 * @param nameEn - English name.
 * @param plannerQueries - Planner search queries.
 * @returns De-duplicated queries, at most {@link MAX_QUERIES}.
 */
export function buildDiscoveryQueries(
  nameVi: string,
  nameEn: string,
  plannerQueries: readonly string[],
): string[] {
  const seen = new Set<string>();
  const queries: string[] = [];
  for (const query of [nameVi, nameEn, ...plannerQueries]) {
    const trimmed = query.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    queries.push(trimmed);
  }
  return queries.slice(0, MAX_QUERIES);
}

/**
 * Photo queries: the two names, then angle-targeted queries whose keyword gives the photo
 * its angle when the Commons title names none (G4 needs at least two angles).
 *
 * @param nameVi - Vietnamese name.
 * @param nameEn - English name.
 * @returns Commons search queries.
 */
export function buildPhotoQueries(nameVi: string, nameEn: string): string[] {
  return [nameVi, nameEn, `${nameVi} mái`, `${nameEn} roof`, `${nameEn} detail`, `${nameVi} cổng`];
}

async function seedCuratedSources(
  dirs: ResearchDirs,
  fetchImpl: FetchLike,
  rejected: RejectedSource[],
): Promise<FetchedSourceProof[]> {
  let yaml: string;
  try {
    yaml = await readFile(dirs.sourcesYaml, "utf8");
  } catch {
    return [];
  }
  const seeds: FetchedSourceProof[] = [];
  for (const entry of parseCuratedSources(yaml)) {
    try {
      const proof = await fetchAndArchiveSource(
        {
          id: entry.id,
          url: entry.url,
          ...(entry.title ? { title: entry.title } : {}),
          ...(entry.publisher ? { publisher: entry.publisher } : {}),
          lang: curatedLang(entry),
          discoveryTier: 0,
          discoveryProvider: CURATED_PROVIDER,
        },
        { snapshotDir: dirs.snapshotDir, fetchImpl },
      );
      seeds.push(proof);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const status = HTTP_STATUS_PATTERN.exec(reason)?.[1];
      rejected.push({ url: entry.url, reason, ...(status ? { httpStatus: Number(status) } : {}) });
    }
  }
  return seeds;
}

/**
 * Keep the paragraphs of a long snapshot that name the monument, plus one paragraph on
 * each side, in original order. Short snapshots, and snapshots that never name the
 * monument, are returned unchanged.
 *
 * Live runs sent the first 24k characters of the Văn Miếu article to the extractor; the
 * Khuê Văn Các section starts later, and the reasoning model spent its whole token budget
 * thinking, so the richest Vietnamese source produced no claims. Every kept paragraph is
 * verbatim, so quotes still ground against the full snapshot.
 *
 * @param text - Full snapshot text.
 * @param terms - Monument names.
 * @param thresholdChars - Length above which the text is focused.
 * @returns Focused text.
 */
export function focusSourceText(
  text: string,
  terms: readonly string[],
  thresholdChars: number = FOCUS_THRESHOLD_CHARS,
): string {
  if (text.length <= thresholdChars) return text;
  const paragraphs = text.split(/\n+/u);
  const keep = new Set<number>();
  paragraphs.forEach((paragraph, index) => {
    if (!mentionsAnyTerm(paragraph, terms)) return;
    for (const near of [index - 1, index, index + 1]) {
      if (near >= 0 && near < paragraphs.length) keep.add(near);
    }
  });
  if (keep.size === 0) return text;
  return [...keep]
    .sort((left, right) => left - right)
    .map((index) => paragraphs[index])
    .join("\n");
}

async function withText(
  repoRoot: string,
  source: FetchedSourceProof,
  terms: readonly string[],
): Promise<SourceWithText> {
  const absolute = path.resolve(repoRoot, source.snapshotPath);
  const text = await readFile(absolute, "utf8");
  return {
    source: { ...source, snapshotPath: toRepoRelative(repoRoot, absolute) },
    text: focusSourceText(text, terms),
  };
}

function relativePhoto(repoRoot: string, photo: PhotoProof): PhotoProof {
  return { ...photo, localPath: toRepoRelative(repoRoot, photo.localPath) };
}

/**
 * Delete generated files (matching `pattern`) in `dir` that this run did not produce or
 * keep: earlier runs' snapshots and photos, and photos the VLM review dropped. Runs only
 * after discovery succeeded, so a failed run leaves the previous files in place.
 *
 * @returns One warning per file that could not be removed.
 */
async function removeStaleFiles(
  dir: string,
  pattern: RegExp,
  keep: ReadonlySet<string>,
): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const stale = names
    .map((name) => path.join(dir, name))
    .filter((file) => pattern.test(path.basename(file)) && !keep.has(file));
  const results = await Promise.allSettled(stale.map((file) => unlink(file)));
  return results.flatMap((result, index) =>
    result.status === "rejected"
      ? [`Stale file not removed (${stale[index]}): ${String(result.reason)}`]
      : [],
  );
}

/**
 * Create the production discovery runner: curated Tier 0 seeds, the Worker A router
 * (with the monument's Commons category from Wikidata), then a VLM photo review.
 * After discovery, snapshots and photos this run did not produce are removed so the
 * folders hold what this run's PROVENANCE.json and MANIFEST.json describe.
 *
 * @param options - Repo root, names, vision client and fetch override.
 * @returns A {@link DiscoveryRunner} for `runStage0Research`.
 */
export function createDiscoveryRunner(
  options: Pick<
    ResearchOnlyOptions,
    "repoRoot" | "nameVi" | "nameEn" | "fetchImpl" | "vision"
  >,
): DiscoveryRunner {
  const fetchImpl = options.fetchImpl ?? fetch;
  return async (request): Promise<DiscoveryOutput> => {
    const dirs = researchDirs(options.repoRoot, request.slug);
    const rejected: RejectedSource[] = [];
    const warnings: string[] = [];
    const cachedSources = await seedCuratedSources(dirs, fetchImpl, rejected);
    const photoCategories = await findCommonsCategories([options.nameVi, options.nameEn], {
      userAgent: WIKIMEDIA_USER_AGENT,
      fetchImpl,
      onWarning: (message) => warnings.push(message),
    });
    const queries = buildDiscoveryQueries(
      options.nameVi,
      options.nameEn,
      request.plan.searchQueries,
    );
    const result = await runTieredDiscovery({
      runId: request.slug,
      monument: request.slug,
      mode: request.mode,
      queries,
      photoQueries: buildPhotoQueries(options.nameVi, options.nameEn),
      relevanceTerms: [options.nameVi, options.nameEn],
      photoCategories,
      photoLimit: PHOTO_DOWNLOAD_LIMIT,
      snapshotDir: dirs.snapshotDir,
      photoDir: dirs.photoDir,
      budget: request.budget,
      cachedSources,
      approveDeepResearch: request.approveDeepResearch,
      fetchImpl,
      tracer: request.tracer,
    });
    const sources = await Promise.all(
      result.sources.map((source) =>
        withText(options.repoRoot, source, [options.nameVi, options.nameEn]),
      ),
    );
    const downloaded = result.photos.map((photo) => relativePhoto(options.repoRoot, photo));
    const review = await reviewPhotos(downloaded, {
      repoRoot: options.repoRoot,
      nameVi: options.nameVi,
      nameEn: options.nameEn,
      vision: options.vision ?? createFireworksVisionClient(),
      tracer: request.tracer,
    });
    const keepFiles = new Set(
      [...sources.map(({ source }) => source.snapshotPath), ...review.kept.map((p) => p.localPath)]
        .map((file) => path.resolve(options.repoRoot, file)),
    );
    warnings.push(
      ...(await removeStaleFiles(dirs.snapshotDir, GENERATED_SNAPSHOT_PATTERN, keepFiles)),
      ...(await removeStaleFiles(dirs.photoDir, GENERATED_PHOTO_PATTERN, keepFiles)),
    );
    warnings.push(
      ...result.warnings,
      ...review.warnings,
      ...review.dropped.map(({ photo, reason }) => `Photo dropped (${photo.id}): ${reason}`),
    );
    for (const warning of warnings) process.stderr.write(`[research] ${warning}\n`);
    return {
      sources,
      photos: review.kept,
      tierMaxUsed: result.tierMaxUsed,
      tier3Runs: result.tier3RunsUsed,
      totalCostUsd: result.totalCostUsd,
      escalationReasons: warnings.filter((warning) => warning.startsWith("Tier ")),
      rejectedSources: [...rejected, ...rejectedFromWarnings(result.warnings)],
      urlAttempts: [
        ...sources.map(({ source }) => ({
          url: source.url,
          httpStatus: source.httpStatus,
          discoveryTier: source.discoveryTier,
          provider: source.discoveryProvider,
        })),
        ...rejected.map((entry) => ({ url: entry.url, httpStatus: entry.httpStatus ?? 0 })),
      ],
    };
  };
}

/**
 * Create the production eval runner: clean-context LLM judge, then the 7-gate eval.
 *
 * @param repoRoot - Repository root used to resolve snapshot and photo paths.
 * @param llmClient - Judge LLM client.
 * @returns An {@link EvalRunner} for `runStage0Research`.
 */
export function createEvalRunner(repoRoot: string, llmClient: ResearchLlmClient): EvalRunner {
  return async ({ bundle, slug, tracer }) => {
    const excerpts: SourceExcerpt[] = await Promise.all(
      bundle.sources.map(async (source) => ({
        sourceId: source.id,
        url: source.url,
        title: source.title,
        text: focusSourceText(
          await readFile(path.resolve(repoRoot, source.snapshotPath), "utf8"),
          [bundle.nameVi, bundle.nameEn],
        ),
      })),
    );
    const judgeResult = await runResearchJudge(
      {
        monument: slug,
        claims: bundle.claims,
        sourceExcerpts: excerpts,
        contradictions: bundle.contradictions,
      },
      llmClient,
      tracer,
    );
    const goldenParams = GOLDEN_PARAMS_BY_MONUMENT[slug];
    return evaluateResearchBundle({
      runId: bundle.runId,
      mode: bundle.mode,
      monument: slug,
      sources: bundle.sources,
      photos: bundle.photos,
      claims: bundle.claims,
      contradictions: bundle.contradictions,
      plan: bundle.plan,
      budget: bundle.budget,
      tier3Runs: bundle.tier3Runs,
      totalCostUsd: bundle.totalCostUsd,
      tierMaxUsed: bundle.tierMaxUsed,
      baseDir: repoRoot,
      judgeResult,
      ...(goldenParams ? { goldenParams } : {}),
      tracer,
    });
  };
}

/**
 * Run Stage 0 research only, with every production component wired in.
 *
 * @param options - Monument identity, mode, approvals, repo root and optional overrides.
 * @returns The Stage 0 result (bundle, provenance, artifact paths).
 */
export async function runResearchOnly(options: ResearchOnlyOptions): Promise<Stage0ResearchResult> {
  const llmClient = options.llmClient ?? createFireworksLlmClient();
  return runStage0Research({
    monument: options.monument,
    nameVi: options.nameVi,
    nameEn: options.nameEn,
    mode: options.mode,
    repoRoot: options.repoRoot,
    approveDeepResearch: options.approveDeepResearch,
    mergeExisting: true,
    llmClient,
    discoveryRunner: createDiscoveryRunner(options),
    evalRunner: createEvalRunner(options.repoRoot, llmClient),
    tracer: options.tracer ?? NOOP_TRACER,
  });
}
