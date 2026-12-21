/**
 * Cost-aware 4-tier discovery router.
 *
 * Tier 0 (existing cache) -> Tier 1 (Wikipedia vi/en + external links + Wikimedia Commons
 * photos) -> Tier 2 (TinySearch / TinyFetch, needs an API key and call budget) -> Tier 3
 * (TinyResearch Deep, only in `deep` mode or in `auto` mode when sources are short and
 * the user approved the paid run). Every tier is wrapped in a trace tool span.
 */
import { NOOP_TRACER, type TraceRecorder } from "../types";
import {
  DEFAULT_RESEARCH_BUDGET,
  ResearchBudgetSchema,
  type DiscoveryTier,
  type FetchedSourceProof,
  type PhotoProof,
  type ResearchBudget,
  type ResearchMode,
} from "./types";
import { fetchWikipediaArticle, searchWikipedia, type WikipediaLang } from "./wikipedia";
import { fetchWikimediaPhotos, type PhotoDownloader } from "./wikimedia";
import { mentionsAnyTerm } from "./relevance.js";
import {
  TINYFISH_UNAVAILABLE_REASON,
  isTinyFishAvailable,
  tinyFetch,
  tinyResearchDeep,
  tinySearch,
  type TinyFishOptions,
  type TinyResearchOutcome,
  type TinySearchCandidate,
} from "./tinyfish";
import {
  archiveSourceText,
  fetchAndArchiveSource,
  type FetchLike,
  type SourceCandidate,
} from "./fetch-proof";

export interface TieredDiscoveryOptions {
  runId: string;
  monument: string;
  mode: ResearchMode;
  queries: string[];
  photoQueries?: string[];
  snapshotDir: string;
  photoDir: string;
  budget?: Partial<ResearchBudget>;
  cachedSources?: FetchedSourceProof[];
  approveDeepResearch?: boolean;
  escalationReason?: string;
  minSources?: number;
  /**
   * Names that a Wikipedia article, or a Commons photo title/description, must mention
   * (accent-insensitive) to be kept. Live search for a monument returns loosely related
   * pages (sports events, other cities); without this filter they reach the extractor,
   * the judge and the ref-photos folder.
   */
  relevanceTerms?: string[];
  /** Commons categories of the monument (Wikidata P373), searched before free text. */
  photoCategories?: string[];
  /** Photos to download, before any later filtering (default max(minPhotos * 2, 6)). */
  photoLimit?: number;
  fetchImpl?: FetchLike;
  downloadImpl?: PhotoDownloader;
  tracer?: TraceRecorder;
  tinyfish?: TinyFishOptions;
}

export interface TieredDiscoveryResult {
  sources: FetchedSourceProof[];
  photos: PhotoProof[];
  deepResearch: TinyResearchOutcome | null;
  tierMaxUsed: DiscoveryTier;
  tier2CallsUsed: number;
  tier3RunsUsed: number;
  totalCostUsd: number;
  warnings: string[];
}

const DEFAULT_MIN_SOURCES = 5;
const WIKIPEDIA_LANGS: WikipediaLang[] = ["vi", "en"];
const MAX_ARTICLES_PER_QUERY = 2;
const MAX_EXTERNAL_LINKS_PER_ARTICLE = 2;
const MAX_EXTERNAL_LINKS_TOTAL = 6;
const MAX_TIER1_SOURCES = 8;
const MAX_TIER2_SOURCES = 6;
const MAX_TINY_RESULTS_PER_QUERY = 5;
const WIKI_HOST_PATTERN = /(^|\.)(wikipedia\.org|wikimedia\.org|wikidata\.org)$/i;

interface DiscoveryState {
  sources: FetchedSourceProof[];
  photos: PhotoProof[];
  warnings: string[];
  seenUrls: Set<string>;
  tierMaxUsed: DiscoveryTier;
  tier1Sources: number;
  tier2Sources: number;
  tier2CallsUsed: number;
  tier2Hits: number;
  tier3RunsUsed: number;
  totalCostUsd: number;
  externalLinks: number;
  deepResearch: TinyResearchOutcome | null;
}

interface RouterDeps {
  snapshotDir: string;
  fetchImpl: FetchLike;
  tracer: TraceRecorder;
}

function createState(): DiscoveryState {
  return {
    sources: [],
    photos: [],
    warnings: [],
    seenUrls: new Set(),
    tierMaxUsed: 0,
    tier1Sources: 0,
    tier2Sources: 0,
    tier2CallsUsed: 0,
    tier2Hits: 0,
    tier3RunsUsed: 0,
    totalCostUsd: 0,
    externalLinks: 0,
    deepResearch: null,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function maxTier(current: DiscoveryTier, next: DiscoveryTier): DiscoveryTier {
  return (current >= next ? current : next) as DiscoveryTier;
}

function slugify(input: string, maxLength = 50): string {
  const sliced = input
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, maxLength);
  let end = sliced.length;
  while (end > 0 && sliced[end - 1] === "-") end--;
  const slug = sliced.slice(0, end);
  return slug || "item";
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "unknown";
  }
}

function isUsefulExternalLink(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    return !WIKI_HOST_PATTERN.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

async function traced<T>(
  tracer: TraceRecorder,
  toolName: string,
  input: Record<string, unknown>,
  fn: () => Promise<T>,
  summarize: (result: T) => string,
): Promise<T> {
  return tracer.withToolSpan(toolName, input, async () => {
    const result = await fn();
    return { result, outputText: summarize(result), passed: true };
  });
}

async function tryArchive(
  candidate: SourceCandidate,
  state: DiscoveryState,
  deps: RouterDeps,
): Promise<FetchedSourceProof | undefined> {
  if (state.seenUrls.has(candidate.url)) return undefined;
  state.seenUrls.add(candidate.url);
  try {
    const proof = await fetchAndArchiveSource(candidate, {
      snapshotDir: deps.snapshotDir,
      fetchImpl: deps.fetchImpl,
      ...(candidate.authorityTier ? { authorityTier: candidate.authorityTier } : {}),
    });
    state.sources.push(proof);
    state.tierMaxUsed = maxTier(state.tierMaxUsed, proof.discoveryTier);
    return proof;
  } catch (error) {
    state.warnings.push(`Source skipped (${candidate.url}): ${errorMessage(error)}`);
    return undefined;
  }
}

async function archiveExternalLinks(
  links: string[],
  articleSlug: string,
  lang: WikipediaLang,
  state: DiscoveryState,
  deps: RouterDeps,
): Promise<void> {
  let perArticle = 0;
  for (const link of links) {
    if (perArticle >= MAX_EXTERNAL_LINKS_PER_ARTICLE) break;
    if (state.externalLinks >= MAX_EXTERNAL_LINKS_TOTAL) break;
    if (!isUsefulExternalLink(link) || state.seenUrls.has(link)) continue;
    state.externalLinks += 1;
    perArticle += 1;
    const candidate: SourceCandidate = {
      id: `wpext-${lang}-${articleSlug}-${perArticle}`,
      url: link,
      lang,
      discoveryTier: 1,
      discoveryProvider: "wikipedia_extlinks",
      authorityTier: "B",
    };
    await tryArchive(candidate, state, deps);
  }
}

async function discoverWikipedia(
  options: TieredDiscoveryOptions,
  state: DiscoveryState,
  deps: RouterDeps,
): Promise<void> {
  for (const query of options.queries) {
    for (const lang of WIKIPEDIA_LANGS) {
      if (state.tier1Sources >= MAX_TIER1_SOURCES) return;
      let hits;
      try {
        hits = await searchWikipedia(query, lang, deps.fetchImpl);
      } catch (error) {
        state.warnings.push(`Wikipedia search failed (${lang}, "${query}"): ${errorMessage(error)}`);
        continue;
      }
      for (const hit of hits.slice(0, MAX_ARTICLES_PER_QUERY)) {
        if (state.tier1Sources >= MAX_TIER1_SOURCES) return;
        await archiveWikipediaArticle(hit.title, lang, state, deps, options.relevanceTerms ?? []);
      }
    }
  }
}

async function archiveWikipediaArticle(
  title: string,
  lang: WikipediaLang,
  state: DiscoveryState,
  deps: RouterDeps,
  relevanceTerms: readonly string[],
): Promise<void> {
  let article;
  try {
    article = await fetchWikipediaArticle(title, lang, deps.fetchImpl);
  } catch (error) {
    state.warnings.push(`Wikipedia article failed (${lang}, "${title}"): ${errorMessage(error)}`);
    return;
  }
  if (!mentionsAnyTerm(`${article.title}\n${article.extract}`, relevanceTerms)) {
    state.warnings.push(
      `Wikipedia article off-topic (${lang}, "${article.title}"): ` +
        `mentions none of ${relevanceTerms.join(" | ")}`,
    );
    return;
  }
  const slug = slugify(article.title);
  const candidate: SourceCandidate = {
    id: `wiki-${lang}-${slug}`,
    url: article.canonicalUrl,
    canonicalUrl: article.canonicalUrl,
    title: article.title,
    publisher: "Wikipedia",
    lang,
    discoveryTier: 1,
    discoveryProvider: `wikipedia_${lang}`,
    authorityTier: "B",
  };
  const proof = await tryArchive(candidate, state, deps);
  if (proof) state.tier1Sources += 1;
  await archiveExternalLinks(article.externalLinks, slug, lang, state, deps);
}

async function discoverPhotos(
  options: TieredDiscoveryOptions,
  state: DiscoveryState,
  budget: ResearchBudget,
  deps: RouterDeps,
): Promise<void> {
  const queries = options.photoQueries ?? options.queries;
  try {
    const photos = await fetchWikimediaPhotos(queries, {
      outputDir: options.photoDir,
      minWidthPx: budget.minPhotoWidthPx,
      limit: options.photoLimit ?? Math.max(budget.minPhotos * 2, 6),
      relevanceTerms: options.relevanceTerms ?? [],
      categories: options.photoCategories ?? [],
      fetchImpl: deps.fetchImpl,
      ...(options.downloadImpl ? { downloadImpl: options.downloadImpl } : {}),
      onWarning: (message) => state.warnings.push(message),
    });
    state.photos.push(...photos);
    if (photos.length > 0) state.tierMaxUsed = maxTier(state.tierMaxUsed, 1);
  } catch (error) {
    state.warnings.push(`Wikimedia photo discovery failed: ${errorMessage(error)}`);
  }
}

function tier2Candidate(hit: TinySearchCandidate, state: DiscoveryState): SourceCandidate {
  state.tier2Hits += 1;
  return {
    id: `tf-${slugify(hostnameOf(hit.url))}-${state.tier2Hits}`,
    url: hit.url,
    title: hit.title,
    discoveryTier: 2,
    discoveryProvider: "tinyfish_search",
    authorityTier: "B",
  };
}

async function archiveTier2Hit(
  hit: TinySearchCandidate,
  state: DiscoveryState,
  budget: ResearchBudget,
  tinyOpts: TinyFishOptions,
  deps: RouterDeps,
): Promise<void> {
  const candidate = tier2Candidate(hit, state);
  const proof = await tryArchive(candidate, state, deps);
  if (proof) {
    state.tier2Sources += 1;
    return;
  }
  if (state.tier2CallsUsed >= budget.maxTier2Calls) return;
  try {
    const outcome = await tinyFetch(hit.url, tinyOpts);
    state.tier2CallsUsed += 1;
    if (!outcome.available || outcome.markdown.trim().length === 0) {
      const reason = outcome.available ? "empty markdown" : outcome.reason;
      state.warnings.push(`TinyFetch fallback skipped (${hit.url}): ${reason}`);
      return;
    }
    const proofViaTiny = await archiveSourceText({
      candidate: { ...candidate, discoveryProvider: "tinyfish_fetch" },
      text: outcome.markdown,
      snapshotDir: deps.snapshotDir,
      authorityTier: "B",
    });
    state.sources.push(proofViaTiny);
    state.tier2Sources += 1;
    state.tierMaxUsed = maxTier(state.tierMaxUsed, 2);
  } catch (error) {
    state.warnings.push(`TinyFetch fallback failed (${hit.url}): ${errorMessage(error)}`);
  }
}

async function discoverTinySearch(
  options: TieredDiscoveryOptions,
  state: DiscoveryState,
  budget: ResearchBudget,
  deps: RouterDeps,
): Promise<void> {
  if (options.mode === "fast") return;
  const tinyOpts: TinyFishOptions = { ...(options.tinyfish ?? {}), fetchImpl: deps.fetchImpl };
  if (!isTinyFishAvailable(tinyOpts)) {
    state.warnings.push(`Tier 2 skipped: ${TINYFISH_UNAVAILABLE_REASON}`);
    return;
  }
  for (const query of options.queries) {
    if (state.tier2CallsUsed >= budget.maxTier2Calls) break;
    if (state.tier2Sources >= MAX_TIER2_SOURCES) break;
    const outcome = await traced(
      deps.tracer,
      "research.tier2_tinysearch",
      { query },
      () => tinySearch(query, tinyOpts),
      (result) =>
        result.available ? `results=${result.results.length}` : `unavailable=${result.reason}`,
    );
    state.tier2CallsUsed += 1;
    if (!outcome.available) {
      state.warnings.push(`TinySearch unavailable: ${outcome.reason}`);
      break;
    }
    for (const hit of outcome.results.slice(0, MAX_TINY_RESULTS_PER_QUERY)) {
      if (state.tier2Sources >= MAX_TIER2_SOURCES) break;
      if (state.seenUrls.has(hit.url)) continue;
      await archiveTier2Hit(hit, state, budget, tinyOpts, deps);
    }
  }
}

async function discoverTinyResearch(
  options: TieredDiscoveryOptions,
  state: DiscoveryState,
  budget: ResearchBudget,
  minSources: number,
  deps: RouterDeps,
): Promise<void> {
  const deepMode = options.mode === "deep";
  const insufficient = state.sources.length < minSources;
  const autoEscalation =
    options.mode === "auto" && insufficient && options.approveDeepResearch === true;
  if (!deepMode && !autoEscalation) return;
  if (budget.maxTier3Runs < 1) {
    state.warnings.push("Tier 3 skipped: budget.maxTier3Runs is 0");
    return;
  }
  const tinyOpts: TinyFishOptions = { ...(options.tinyfish ?? {}), fetchImpl: deps.fetchImpl };
  const goal = `${options.monument}: ${options.queries.join("; ")}`;
  const remainingBudget = budget.maxCostUsd - state.totalCostUsd;
  const outcome = await traced(
    deps.tracer,
    "research.tier3_tinyresearch",
    { mode: options.mode, insufficientSources: insufficient },
    () =>
      tinyResearchDeep(goal, {
        ...tinyOpts,
        approveDeepResearch: options.approveDeepResearch === true,
        ...(options.escalationReason !== undefined
          ? { escalationReason: options.escalationReason }
          : {}),
        maxCostUsd: remainingBudget,
      }),
    (result) => `status=${result.status}`,
  );
  state.deepResearch = outcome;
  if (outcome.status === "completed") {
    state.tier3RunsUsed = 1;
    state.totalCostUsd += outcome.costUsd;
    state.tierMaxUsed = maxTier(state.tierMaxUsed, 3);
  } else if (outcome.status === "awaiting_approval") {
    state.warnings.push(`Tier 3 awaiting approval: ${outcome.reason}`);
  } else {
    state.warnings.push(`Tier 3 unavailable: ${outcome.reason}`);
  }
}

function seedTier0(
  options: TieredDiscoveryOptions,
  state: DiscoveryState,
  deps: RouterDeps,
): Promise<void> {
  return traced(
    deps.tracer,
    "research.tier0_cache",
    { cached: options.cachedSources?.length ?? 0 },
    async () => {
      for (const cached of options.cachedSources ?? []) {
        if (state.seenUrls.has(cached.url) || state.seenUrls.has(cached.canonicalUrl)) continue;
        state.sources.push(cached);
        state.seenUrls.add(cached.url);
        state.seenUrls.add(cached.canonicalUrl);
      }
    },
    () => `cached=${options.cachedSources?.length ?? 0}`,
  );
}

/**
 * Run tiered discovery for one monument research run.
 *
 * @param options - Mode, queries, output directories, budget, approval flags and injectables.
 * @returns Sources, photos, deep-research outcome, tier usage, cost and warnings.
 */
export async function runTieredDiscovery(
  options: TieredDiscoveryOptions,
): Promise<TieredDiscoveryResult> {
  if (!options.monument.trim()) throw new Error("runTieredDiscovery: monument is required");
  if (!options.snapshotDir) throw new Error("runTieredDiscovery: snapshotDir is required");
  if (!options.photoDir) throw new Error("runTieredDiscovery: photoDir is required");
  const budget = ResearchBudgetSchema.parse({
    ...DEFAULT_RESEARCH_BUDGET,
    ...(options.budget ?? {}),
  });
  const deps: RouterDeps = {
    snapshotDir: options.snapshotDir,
    fetchImpl: options.fetchImpl ?? fetch,
    tracer: options.tracer ?? NOOP_TRACER,
  };
  const state = createState();
  const minSources = options.minSources ?? DEFAULT_MIN_SOURCES;
  await seedTier0(options, state, deps);
  await traced(
    deps.tracer,
    "research.tier1_wikipedia",
    { queries: options.queries.length },
    async () => {
      await discoverWikipedia(options, state, deps);
      return state.tier1Sources;
    },
    (count) => `tier1Sources=${count}`,
  );
  await traced(
    deps.tracer,
    "research.tier1_wikimedia",
    { queries: (options.photoQueries ?? options.queries).length },
    async () => {
      await discoverPhotos(options, state, budget, deps);
      return state.photos.length;
    },
    (count) => `photos=${count}`,
  );
  await discoverTinySearch(options, state, budget, deps);
  await discoverTinyResearch(options, state, budget, minSources, deps);
  deps.tracer.recordMetrics({
    "timber.research.sources": state.sources.length,
    "timber.research.photos": state.photos.length,
    "timber.research.tier_max_used": state.tierMaxUsed,
    "timber.research.tier2_calls": state.tier2CallsUsed,
    "timber.research.tier3_runs": state.tier3RunsUsed,
    "timber.research.cost_usd": state.totalCostUsd,
  });
  return {
    sources: state.sources,
    photos: state.photos,
    deepResearch: state.deepResearch,
    tierMaxUsed: state.tierMaxUsed,
    tier2CallsUsed: state.tier2CallsUsed,
    tier3RunsUsed: state.tier3RunsUsed,
    totalCostUsd: state.totalCostUsd,
    warnings: state.warnings,
  };
}
