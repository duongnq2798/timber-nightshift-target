/**
 * Stage 0 research pipeline orchestration (steps 0.1 through 0.7).
 *
 * Chains the Lead Planner, an injectable discovery runner (Worker A router), the heritage
 * authority filter and duplicate detector, the grounded extractor, and an injectable eval
 * runner (Worker C 7-gate eval), then writes every Stage 0 artifact to disk.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { NOOP_TRACER, type StageName, type TraceRecorder } from "../types.js";
import {
  classifySourceAuthority,
  deduplicateSources,
  type SourceWithText,
} from "./authority.js";
import {
  MaterialDraftSchema,
  SculptDraftSchema,
  extractClaimsFromSources,
} from "./extractor.js";
import { createFireworksLlmClient, generateResearchPlan } from "./planner.js";
import {
  ContradictionSchema,
  DiscoveryTierSchema,
  ExtractedClaimSchema,
  FetchedSourceProofSchema,
  PhotoProofSchema,
  ResearchBudgetSchema,
  ResearchEvalReportSchema,
  ResearchModeSchema,
  ResearchPlanSchema,
  type DiscoveryTier,
  type FetchedSourceProof,
  type PhotoProof,
  type ResearchBudget,
  type ResearchEvalReport,
  type ResearchLlmClient,
  type ResearchMode,
  type ResearchPlan,
  type SourceAuthorityTier,
} from "./types.js";

const RESEARCH_STAGE: StageName = "research";
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** One URL the discovery layer attempted to fetch. */
export interface UrlAttempt {
  url: string;
  httpStatus: number;
  discoveryTier?: DiscoveryTier;
  provider?: string;
}

/** A candidate source that was discarded before extraction. */
export interface RejectedSource {
  url: string;
  reason: string;
  authorityTier?: SourceAuthorityTier;
  httpStatus?: number;
}

/** Request passed to the injectable discovery runner. */
export interface DiscoveryRequest {
  plan: ResearchPlan;
  slug: string;
  mode: ResearchMode;
  budget: ResearchBudget;
  approveDeepResearch: boolean;
  tracer: TraceRecorder;
}

/** Output returned by the injectable discovery runner. */
export interface DiscoveryOutput {
  sources: SourceWithText[];
  photos: PhotoProof[];
  tierMaxUsed: DiscoveryTier;
  tier3Runs?: number;
  totalCostUsd?: number;
  escalationReasons?: string[];
  rejectedSources?: RejectedSource[];
  urlAttempts?: UrlAttempt[];
}

/** Injectable discovery boundary (Worker A router in production, mock in tests). */
export type DiscoveryRunner = (request: DiscoveryRequest) => Promise<DiscoveryOutput>;

/** Request passed to the injectable eval runner. */
export interface EvalRequest {
  bundle: ResearchBundle;
  slug: string;
  tracer: TraceRecorder;
}

/** Injectable eval boundary (Worker C 7-gate eval in production, mock in tests). */
export type EvalRunner = (request: EvalRequest) => Promise<ResearchEvalReport>;

export const ResearchBundleSchema = z.object({
  runId: z.string().min(1),
  monument: z.string().min(1),
  nameVi: z.string(),
  nameEn: z.string(),
  mode: ResearchModeSchema,
  generatedAt: z.string(),
  plan: ResearchPlanSchema,
  sources: z.array(FetchedSourceProofSchema),
  photos: z.array(PhotoProofSchema),
  claims: z.array(ExtractedClaimSchema),
  contradictions: z.array(ContradictionSchema),
  materials: z.array(MaterialDraftSchema),
  sculpts: z.array(SculptDraftSchema),
  ungroundedClaimIds: z.array(z.string()),
  failedSourceIds: z.array(z.string()),
  budget: ResearchBudgetSchema,
  tierMaxUsed: DiscoveryTierSchema,
  tier3Runs: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  escalationReasons: z.array(z.string()),
  eval: ResearchEvalReportSchema.optional(),
});

export type ResearchBundle = z.infer<typeof ResearchBundleSchema>;

const ProvenanceSourceSchema = z.object({
  id: z.string(),
  url: z.string(),
  canonicalUrl: z.string(),
  authorityTier: z.enum(["A", "B", "C"]),
  httpStatus: z.number().int(),
  sha256: z.string(),
  byteLength: z.number().int().nonnegative(),
  tokenEstimate: z.number().int().nonnegative(),
  snapshotPath: z.string(),
  discoveryTier: DiscoveryTierSchema,
  discoveryProvider: z.string(),
  duplicateOf: z.string().optional(),
  kept: z.boolean(),
  exclusionReason: z.string().optional(),
});

export const ProvenanceSchema = z.object({
  generatedAt: z.string(),
  runId: z.string().min(1),
  monument: z.string().min(1),
  mode: ResearchModeSchema,
  budget: ResearchBudgetSchema,
  tierMaxUsed: DiscoveryTierSchema,
  tier3Runs: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  escalationReasons: z.array(z.string()),
  sources: z.array(ProvenanceSourceSchema),
  rejectedSources: z.array(
    z.object({
      url: z.string(),
      reason: z.string(),
      authorityTier: z.enum(["A", "B", "C"]).optional(),
      httpStatus: z.number().int().optional(),
    }),
  ),
  urlAttempts: z.array(
    z.object({
      url: z.string(),
      httpStatus: z.number().int(),
      discoveryTier: DiscoveryTierSchema.optional(),
      provider: z.string().optional(),
    }),
  ),
});

export type Provenance = z.infer<typeof ProvenanceSchema>;

export const PhotoManifestSchema = z.object({
  monument: z.string().min(1),
  generatedAt: z.string(),
  minPhotoWidthPx: z.number().int().positive(),
  photos: z.array(PhotoProofSchema),
});

export type PhotoManifest = z.infer<typeof PhotoManifestSchema>;

/** Options for {@link runStage0Research}. */
export interface Stage0ResearchOptions {
  monument: string;
  nameVi: string;
  nameEn: string;
  mode?: ResearchMode;
  budget?: Partial<ResearchBudget>;
  repoRoot?: string;
  runId?: string;
  mergeExisting?: boolean;
  approveDeepResearch?: boolean;
  llmClient?: ResearchLlmClient;
  discoveryRunner: DiscoveryRunner;
  evalRunner?: EvalRunner;
  tracer?: TraceRecorder;
  concurrency?: number;
  now?: () => Date;
}

/** Paths of the artifacts written by {@link runStage0Research}. */
export interface Stage0ArtifactPaths {
  sourcesYaml: string;
  targetParamsJson: string;
  provenanceJson: string;
  photoManifestJson: string;
  bundleJson: string;
  evalJson?: string;
}

/** Result returned by {@link runStage0Research}. */
export interface Stage0ResearchResult {
  bundle: ResearchBundle;
  provenance: Provenance;
  artifacts: Stage0ArtifactPaths;
}

function formatRunId(date: Date): string {
  return `run-${date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/u, "Z")}`;
}

function validateSlug(slug: string): string {
  if (!SLUG_PATTERN.test(slug)) {
    throw new Error(`Invalid monument slug "${slug}": use lowercase letters, digits and hyphens`);
  }
  return slug;
}

interface AuthorityFilterResult {
  kept: SourceWithText[];
  excluded: Array<{ entry: SourceWithText; reason: string }>;
  all: SourceWithText[];
}

function applyAuthorityFilter(sources: ReadonlyArray<SourceWithText>): AuthorityFilterResult {
  const classified = sources.map((entry) => ({
    ...entry,
    source: {
      ...entry.source,
      authorityTier: classifySourceAuthority(entry.source.url),
    },
  }));
  const deduped = deduplicateSources(classified);
  const unique = deduped.filter((entry) => entry.source.duplicateOf === undefined);
  const hasHighAuthority = unique.some((entry) => entry.source.authorityTier !== "C");
  const kept: SourceWithText[] = [];
  const excluded: Array<{ entry: SourceWithText; reason: string }> = [];
  for (const entry of deduped) {
    if (entry.source.duplicateOf !== undefined) {
      excluded.push({ entry, reason: `duplicate_of:${entry.source.duplicateOf}` });
    } else if (hasHighAuthority && entry.source.authorityTier === "C") {
      excluded.push({ entry, reason: "low_authority" });
    } else {
      kept.push(entry);
    }
  }
  return { kept, excluded, all: deduped };
}

function yamlScalar(value: string | number | boolean): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const plainSafe =
    /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u.test(value) &&
    !/^(true|false|null|yes|no|on|off)$/iu.test(value) &&
    !/^\d{4}-\d{2}-\d{2}/u.test(value);
  return plainSafe ? value : JSON.stringify(value);
}

function sourceYamlLines(source: FetchedSourceProof): string[] {
  const fields: Array<[string, string | number | boolean]> = [
    ["id", source.id],
    ["title", source.title],
    ["publisher", source.publisher],
    ["lang", source.lang],
    ["url", source.url],
    ["canonical_url", source.canonicalUrl],
    ["authority_tier", source.authorityTier],
    ["http_status", source.httpStatus],
    ["fetched_at", source.fetchedAt],
    ["sha256", source.sha256],
    ["byte_length", source.byteLength],
    ["token_estimate", source.tokenEstimate],
    ["snapshot_path", source.snapshotPath],
    ["discovery_tier", source.discoveryTier],
    ["discovery_provider", source.discoveryProvider],
  ];
  if (source.duplicateOf !== undefined) fields.push(["duplicate_of", source.duplicateOf]);
  const lines = [`  - ${fields[0]?.[0]}: ${yamlScalar(fields[0]?.[1] ?? "")}`];
  for (const [key, value] of fields.slice(1)) {
    lines.push(`    ${key}: ${yamlScalar(value)}`);
  }
  return lines;
}

/** Discovery provider of sources.yaml entries curated by hand (re-fetched as Tier 0). */
export const CURATED_PROVIDER = "curated_sources_yaml";

const EMITTED_SOURCE_KEYS = new Set([
  "id",
  "title",
  "publisher",
  "lang",
  "url",
  "canonical_url",
  "authority_tier",
  "http_status",
  "fetched_at",
  "sha256",
  "byte_length",
  "token_estimate",
  "snapshot_path",
  "discovery_tier",
  "discovery_provider",
  "duplicate_of",
]);

/** Existing sources.yaml content to merge into a new run. */
interface ExistingSources {
  /** Blocks of entries the new run does not touch, kept verbatim. */
  blocks: string[];
  /** Per re-fetched id, the curated lines this writer does not emit (e.g. `date:`). */
  extrasById: Map<string, string[]>;
}

function renderSourcesYaml(
  slug: string,
  nameVi: string,
  nameEn: string,
  sources: ReadonlyArray<FetchedSourceProof>,
  existing: ExistingSources,
): string {
  const existingBlocks = existing.blocks;
  const lines = [
    "monument:",
    `  id: ${yamlScalar(slug)}`,
    "  name:",
    `    vi: ${yamlScalar(nameVi)}`,
    `    en: ${yamlScalar(nameEn)}`,
    "",
  ];
  if (existingBlocks.length === 0 && sources.length === 0) {
    lines.push("sources: []", "");
    return lines.join("\n");
  }
  lines.push("sources:");
  for (const block of existingBlocks) lines.push(...block.split("\n"));
  for (const source of sources) {
    lines.push(...sourceYamlLines(source), ...(existing.extrasById.get(source.id) ?? []));
  }
  lines.push("");
  return lines.join("\n");
}

interface ParsedYamlSource {
  id?: string;
  url?: string;
  block: string;
}

function unquoteYaml(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1);
  return trimmed;
}

/**
 * Find the raw value of the first indented `id:` (optionally `- id:`) line in a block.
 * Scanned per line without regex backtracking.
 */
function findIdValue(block: string): string | undefined {
  for (const line of block.split("\n")) {
    const body = line.trimStart();
    if (body.length === line.length) continue;
    let key = body;
    if (key.startsWith("-")) {
      const afterDash = key.slice(1);
      key = afterDash.trimStart();
      if (key.length === afterDash.length) continue;
    }
    if (!key.startsWith("id:")) continue;
    const value = key.slice(3);
    if (value.length > 0) return value;
  }
  return undefined;
}

/**
 * Parse the `sources:` list of an existing sources.yaml into raw blocks so merging keeps
 * every existing entry, including fields this writer does not emit.
 */
function parseExistingSourceBlocks(yaml: string): ParsedYamlSource[] {
  const blocks: ParsedYamlSource[] = [];
  let inSources = false;
  let current: string[] | undefined;
  const flush = (): void => {
    if (current === undefined) return;
    const block = current.join("\n");
    const idValue = findIdValue(block);
    const urlMatch = /^[^\S\n]+url:\s*(.+)$/mu.exec(block);
    blocks.push({
      id: idValue !== undefined ? unquoteYaml(idValue) : undefined,
      url: urlMatch?.[1] !== undefined ? unquoteYaml(urlMatch[1]) : undefined,
      block,
    });
  };
  for (const line of yaml.split(/\r?\n/)) {
    if (/^sources:\s*(?:\[\]\s*)?$/u.test(line)) {
      inSources = line.startsWith("sources:") && !line.includes("[]");
      flush();
      current = undefined;
      continue;
    }
    if (!inSources) continue;
    if (/^\s{2}- /u.test(line)) {
      flush();
      current = [line];
    } else if (current !== undefined && /^\s{4}\S/u.test(line)) {
      current.push(line);
    } else if (/^\S/u.test(line)) {
      flush();
      current = undefined;
      inSources = false;
    }
  }
  flush();
  return blocks;
}

function extraLines(block: string): string[] {
  return block
    .split("\n")
    .slice(1)
    .filter((line) => {
      const key = /^\s{4}([a-z_]+):/u.exec(line)?.[1];
      return key !== undefined && !EMITTED_SOURCE_KEYS.has(key);
    });
}

async function readExistingSourceBlocks(
  sourcesYamlPath: string,
  incoming: ReadonlyArray<FetchedSourceProof>,
): Promise<ExistingSources> {
  let raw: string;
  try {
    raw = await readFile(sourcesYamlPath, "utf8");
  } catch {
    return { blocks: [], extrasById: new Map() };
  }
  const incomingIds = new Set(incoming.map((source) => source.id));
  const incomingUrls = new Set(incoming.map((source) => source.url));
  const blocks: string[] = [];
  const extrasById = new Map<string, string[]>();
  for (const block of parseExistingSourceBlocks(raw)) {
    const idTaken = block.id !== undefined && incomingIds.has(block.id);
    const urlTaken = block.url !== undefined && incomingUrls.has(block.url);
    const provider = /^[ \t]+discovery_provider:\s*(\S+)/mu.exec(block.block)?.[1];
    const discoveredByEarlierRun = provider !== undefined && provider !== CURATED_PROVIDER;
    if (!idTaken && !urlTaken) {
      // An entry an earlier run discovered and this run did not find again is obsolete:
      // its snapshot was replaced. Hand-curated entries always stay.
      if (!discoveredByEarlierRun) blocks.push(block.block);
    } else if (idTaken && block.id !== undefined) {
      const extras = extraLines(block.block);
      if (extras.length > 0) extrasById.set(block.id, extras);
    }
  }
  return { blocks, extrasById };
}

async function writeJson(target: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function writeText(target: string, text: string): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, text, "utf8");
}

function buildProvenance(
  meta: {
    generatedAt: string;
    runId: string;
    slug: string;
    mode: ResearchMode;
    budget: ResearchBudget;
  },
  discovery: DiscoveryOutput,
  filter: AuthorityFilterResult,
  allSources: ReadonlyArray<SourceWithText>,
): Provenance {
  const exclusionByUrl = new Map<string, string>(
    filter.excluded.map(({ entry, reason }) => [entry.source.url, reason]),
  );
  const keptUrls = new Set(filter.kept.map((entry) => entry.source.url));
  const sources = allSources.map((entry) => ({
    ...entry.source,
    kept: keptUrls.has(entry.source.url),
    ...(exclusionByUrl.has(entry.source.url)
      ? { exclusionReason: exclusionByUrl.get(entry.source.url) as string }
      : {}),
  }));
  return ProvenanceSchema.parse({
    generatedAt: meta.generatedAt,
    runId: meta.runId,
    monument: meta.slug,
    mode: meta.mode,
    budget: meta.budget,
    tierMaxUsed: discovery.tierMaxUsed,
    tier3Runs: discovery.tier3Runs ?? 0,
    totalCostUsd: discovery.totalCostUsd ?? 0,
    escalationReasons: discovery.escalationReasons ?? [],
    sources,
    rejectedSources: discovery.rejectedSources ?? [],
    urlAttempts: discovery.urlAttempts ?? [],
  });
}

function resolveLlmClient(options: Stage0ResearchOptions): ResearchLlmClient {
  return options.llmClient ?? createFireworksLlmClient();
}

function artifactPaths(root: string, slug: string, runId: string): Stage0ArtifactPaths {
  return {
    sourcesYaml: path.join(root, "source-scraper", "SOURCES", slug, "sources.yaml"),
    targetParamsJson: path.join(root, "source-scraper", "SOURCES", slug, "target-params.json"),
    provenanceJson: path.join(root, "source-scraper", "SOURCES", slug, "PROVENANCE.json"),
    photoManifestJson: path.join(
      root,
      "texture-pipeline",
      "SOURCES",
      slug,
      "ref-photos",
      "MANIFEST.json",
    ),
    bundleJson: path.join(root, "orchestrator", "runs", slug, runId, "research-bundle.json"),
  };
}

interface ResearchStageState {
  plan: ResearchPlan;
  discovery: DiscoveryOutput;
  filter: AuthorityFilterResult;
  allSources: SourceWithText[];
  extraction: Awaited<ReturnType<typeof extractClaimsFromSources>>;
}

async function runResearchStages(
  options: Stage0ResearchOptions,
  meta: { slug: string; mode: ResearchMode; budget: ResearchBudget; tracer: TraceRecorder },
): Promise<ResearchStageState> {
  const { tracer } = meta;
  const llmClient = resolveLlmClient(options);
  const plan = await generateResearchPlan(
    { monument: options.monument, nameVi: options.nameVi, nameEn: options.nameEn },
    llmClient,
    tracer,
  );
  const discovery = await tracer.withStageSpan(RESEARCH_STAGE, { step: "0.2" }, () =>
    options.discoveryRunner({
      plan,
      slug: meta.slug,
      mode: meta.mode,
      budget: meta.budget,
      approveDeepResearch: options.approveDeepResearch ?? false,
      tracer,
    }),
  );
  const filter = applyAuthorityFilter(discovery.sources);
  const extraction = await extractClaimsFromSources(plan, filter.kept, llmClient, {
    concurrency: options.concurrency,
    tracer,
  });
  return { plan, discovery, filter, allSources: filter.all, extraction };
}

/**
 * Run the whole Stage 0 research pipeline (steps 0.1 to 0.7) for one monument.
 *
 * Writes `sources.yaml`, `target-params.json`, `PROVENANCE.json`, the ref-photos
 * `MANIFEST.json`, and `research-bundle.json` (plus `research-eval.json` when an eval
 * runner is provided). With `mergeExisting`, hand-curated `sources.yaml` entries whose id
 * and url are not part of the new run are preserved, and fields this writer does not
 * emit (such as `date:`) are carried onto re-fetched entries; entries an earlier run
 * discovered are dropped unless found again.
 *
 * @param options - Monument identity, mode/budget, injected runners, LLM client and tracer.
 * @returns The validated bundle, provenance and absolute artifact paths.
 */
export async function runStage0Research(
  options: Stage0ResearchOptions,
): Promise<Stage0ResearchResult> {
  const slug = validateSlug(options.monument);
  const now = options.now ?? (() => new Date());
  const generatedAt = now().toISOString();
  const runId = options.runId ?? formatRunId(now());
  const mode: ResearchMode = options.mode ?? "auto";
  const budget = ResearchBudgetSchema.parse(options.budget ?? {});
  const tracer = options.tracer ?? NOOP_TRACER;
  const root = options.repoRoot ?? REPO_ROOT;
  const artifacts = artifactPaths(root, slug, runId);

  return tracer.withRunSpan({ runId, monument: slug, mode }, async () => {
    const state = await runResearchStages(options, { slug, mode, budget, tracer });
    const provenance = buildProvenance(
      { generatedAt, runId, slug, mode, budget },
      state.discovery,
      state.filter,
      state.allSources,
    );

    const baseBundle = ResearchBundleSchema.parse({
      runId,
      monument: slug,
      nameVi: options.nameVi,
      nameEn: options.nameEn,
      mode,
      generatedAt,
      plan: state.plan,
      sources: state.filter.kept.map((entry) => entry.source),
      photos: state.discovery.photos,
      claims: state.extraction.claims,
      contradictions: state.extraction.contradictions,
      materials: state.extraction.materials,
      sculpts: state.extraction.sculpts,
      ungroundedClaimIds: state.extraction.ungroundedClaimIds,
      failedSourceIds: state.extraction.failedSourceIds,
      budget,
      tierMaxUsed: state.discovery.tierMaxUsed,
      tier3Runs: state.discovery.tier3Runs ?? 0,
      totalCostUsd: state.discovery.totalCostUsd ?? 0,
      escalationReasons: state.discovery.escalationReasons ?? [],
    });

    const evalReport = options.evalRunner
      ? await tracer.withStageSpan(RESEARCH_STAGE, { step: "0.7" }, () =>
          options.evalRunner?.({ bundle: baseBundle, slug, tracer }) ?? Promise.resolve(undefined),
        )
      : undefined;
    const bundle = evalReport
      ? ResearchBundleSchema.parse({ ...baseBundle, eval: evalReport })
      : baseBundle;

    const keptSources = state.filter.kept.map((entry) => entry.source);
    const existingSources: ExistingSources = options.mergeExisting
      ? await readExistingSourceBlocks(artifacts.sourcesYaml, keptSources)
      : { blocks: [], extrasById: new Map() };
    await writeText(
      artifacts.sourcesYaml,
      renderSourcesYaml(
        slug,
        options.nameVi,
        options.nameEn,
        state.filter.kept.map((entry) => entry.source),
        existingSources,
      ),
    );
    await writeJson(artifacts.targetParamsJson, state.plan.targetParams);
    await writeJson(artifacts.provenanceJson, provenance);
    const manifest: PhotoManifest = {
      monument: slug,
      generatedAt,
      minPhotoWidthPx: budget.minPhotoWidthPx,
      photos: state.discovery.photos,
    };
    await writeJson(artifacts.photoManifestJson, manifest);
    await writeJson(artifacts.bundleJson, bundle);
    const finalArtifacts: Stage0ArtifactPaths = { ...artifacts };
    if (evalReport) {
      const evalJson = path.join(root, "orchestrator", "runs", slug, runId, "research-eval.json");
      await writeJson(evalJson, evalReport);
      finalArtifacts.evalJson = evalJson;
    }
    return { bundle, provenance, artifacts: finalArtifacts };
  });
}
