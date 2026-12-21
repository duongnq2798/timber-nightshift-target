/**
 * Automatic discovery of rendered GPU shots and Stage 0 reference photos for the
 * v4.4 live VLM review.
 *
 * Rendered shots come from the matching `docs/shots/<version>/` folder whose filenames
 * mention the monument slug or its initials (e.g. `kvc` for `khue-van-cac`) and cover the
 * most canonical views (newest folder wins ties), plus any matching shot inside
 * `orchestrator/runs/<monument>/`. Filenames are mapped to
 * the canonical {@link REQUIRED_VLM_VIEWS} labels so the critic prompt can check coverage.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { missingRequiredVlmViews } from "./vlm-critic.js";
import type { VlmImageInput } from "./vlm-client.js";

/** Most reference photos attached to one VLM review call. */
export const MAX_REFERENCE_PHOTOS = 3;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const RUNS_MAX_DEPTH = 4;
const PHOTOS_MAX_DEPTH = 6;

/** Everything the live VLM review needs for one monument. */
export interface DiscoveredVlmInputs {
  /** Renders followed by reference photos, ready for the vision request. */
  images: VlmImageInput[];
  /** Rendered GPU shots only. */
  renders: VlmImageInput[];
  /** Stage 0 reference photos only (at most {@link MAX_REFERENCE_PHOTOS}). */
  references: VlmImageInput[];
  /** Canonical view labels covered by the renders (including derived aliases). */
  renderedLabels: string[];
  /** Required views still missing from the renders. */
  missingViews: string[];
}

interface ShotEntry {
  image: VlmImageInput;
  labels: string[];
}

/**
 * Filename tokens that identify a monument's shots: the slug plus its initials.
 *
 * @param monument - Monument slug, e.g. `khue-van-cac`.
 * @returns Lowercased tokens, e.g. `["khue-van-cac", "kvc"]`.
 */
export function monumentTokens(monument: string): string[] {
  const slug = monument.trim().toLowerCase();
  const parts = slug.split(/[-_\s]+/).filter((part) => part.length > 0);
  const initials = parts.map((part) => part[0]).join("");
  const tokens = new Set<string>([slug]);
  if (initials.length >= 2 && initials !== slug) tokens.add(initials);
  return [...tokens];
}

function isImageFile(file: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(file).toLowerCase());
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function listImages(dir: string): string[] {
  if (!isDir(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .map((name) => path.join(dir, name))
    .filter((file) => isImageFile(file) && isFile(file))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function listVersionDirs(shotsRoot: string): string[] {
  if (!isDir(shotsRoot)) return [];
  let names: string[];
  try {
    names = readdirSync(shotsRoot);
  } catch {
    return [];
  }
  return names
    .map((name) => path.join(shotsRoot, name))
    .filter((dir) => isDir(dir))
    .sort((a, b) => compareVersions(path.basename(b), path.basename(a)));
}

function versionParts(name: string): number[] {
  const match = /(\d+(?:\.\d+)*)/.exec(name);
  if (match?.[1] === undefined) return [0];
  return match[1].split(".").map((part) => Number.parseInt(part, 10));
}

function compareVersions(left: string, right: string): number {
  const a = versionParts(left);
  const b = versionParts(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return left.localeCompare(right);
}

function matchesMonument(file: string, tokens: readonly string[]): boolean {
  const name = path.basename(file).toLowerCase();
  return tokens.some((token) => name.includes(token));
}

/**
 * Map a shot filename to canonical view labels.
 *
 * Keywords win in a fixed priority so a file such as `03-kvc-heritage-hero.png`
 * maps to one entry carrying both `hero_3_4` and `heritage_pbr` without duplicates.
 *
 * @param filePath - Absolute or relative shot path.
 * @param tokens - Monument tokens stripped from a fallback label.
 * @returns One or more labels; the first is the image's primary label.
 */
export function labelsForShot(filePath: string, tokens: readonly string[] = []): string[] {
  const stem = path.basename(filePath, path.extname(filePath)).toLowerCase();
  if (stem.includes("topdown") || stem.includes("shadow")) return ["topdown_shadow"];
  if (stem.includes("wooden")) return ["wooden_cad"];
  if (stem.includes("closeup") || stem.includes("front")) {
    return ["front_doorway", "roof_gable_closeup"];
  }
  if (stem.includes("heritage-hero") || stem.includes("heritage_hero")) {
    return ["hero_3_4", "heritage_pbr"];
  }
  if (stem.includes("heritage")) return ["hero_3_4", "heritage_pbr"];
  return [fallbackLabel(filePath, tokens)];
}

function trimUnderscores(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "_") start++;
  while (end > start && value[end - 1] === "_") end--;
  return value.slice(start, end);
}

function fallbackLabel(filePath: string, tokens: readonly string[]): string {
  let stem = path.basename(filePath, path.extname(filePath)).toLowerCase();
  stem = stem.replace(/^\d+[-_\s]*/, "");
  for (const token of tokens) {
    if (stem === token) continue;
    stem = stem.split(token).join("-");
  }
  const cleaned = trimUnderscores(stem.replace(/[^a-z0-9]+/g, "_"));
  return cleaned.length > 0 ? cleaned : "view";
}

function shotEntry(file: string, tokens: readonly string[]): ShotEntry {
  const labels = labelsForShot(file, tokens);
  const label = labels[0] as string;
  return { image: { label, path: file, kind: "render" }, labels };
}

function walkImages(dir: string, maxDepth: number, depth = 0): string[] {
  if (depth > maxDepth || !isDir(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const name of entries) {
    if (name === "node_modules" || name === ".git") continue;
    const full = path.join(dir, name);
    if (isDir(full)) {
      files.push(...walkImages(full, maxDepth, depth + 1));
    } else if (isImageFile(full) && isFile(full)) {
      files.push(full);
    }
  }
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function walkPhotoDirs(dir: string, monument: string, maxDepth: number, depth = 0): string[] {
  if (depth > maxDepth || !isDir(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const name of entries) {
    if (name === "node_modules" || name === ".git") continue;
    const full = path.join(dir, name);
    if (!isDir(full)) continue;
    const lower = name.toLowerCase();
    const inMonumentPath = full.toLowerCase().includes(`/${monument.toLowerCase()}/`);
    if ((lower === "photos" || lower === "ref-photos") && inMonumentPath) {
      found.push(full);
      continue;
    }
    found.push(...walkPhotoDirs(full, monument, maxDepth, depth + 1));
  }
  return found.sort((a, b) => a.localeCompare(b));
}

function labelCoverage(entries: readonly ShotEntry[]): number {
  return new Set(entries.flatMap((entry) => entry.labels)).size;
}

function discoverRenders(baseDir: string, monument: string): ShotEntry[] {
  const tokens = monumentTokens(monument);
  const seen = new Set<string>();
  const shotsRoot = path.join(baseDir, "docs", "shots");
  let entries: ShotEntry[] = [];
  let bestCoverage = -1;
  for (const versionDir of listVersionDirs(shotsRoot)) {
    const files = listImages(versionDir).filter((file) => matchesMonument(file, tokens));
    if (files.length === 0) continue;
    const candidate = files.map((file) => shotEntry(file, tokens));
    const coverage = labelCoverage(candidate);
    if (coverage > bestCoverage) {
      entries = candidate;
      bestCoverage = coverage;
    }
  }
  for (const entry of entries) {
    seen.add(entry.image.path);
  }
  const runsDir = path.join(baseDir, "orchestrator", "runs", monument);
  for (const file of walkImages(runsDir, RUNS_MAX_DEPTH)) {
    if (seen.has(file)) continue;
    const parent = path.basename(path.dirname(file)).toLowerCase();
    const inShotDir = parent === "shots" || parent === "renders";
    if (!matchesMonument(file, tokens) && !inShotDir) continue;
    seen.add(file);
    entries.push(shotEntry(file, tokens));
  }
  return entries;
}

function discoverReferences(baseDir: string, monument: string): VlmImageInput[] {
  const dirs: string[] = [];
  for (const root of ["sources", "SOURCES"]) {
    const refDir = path.join(baseDir, "texture-pipeline", root, monument, "ref-photos");
    if (isDir(refDir)) dirs.push(refDir);
  }
  const runsRoot = path.join(baseDir, "orchestrator", "runs");
  dirs.push(...walkPhotoDirs(runsRoot, monument, PHOTOS_MAX_DEPTH));
  const references: VlmImageInput[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    for (const file of listImages(dir)) {
      if (seen.has(file)) continue;
      seen.add(file);
      references.push({
        label: `reference_${references.length + 1}`,
        path: file,
        kind: "reference",
      });
      if (references.length >= MAX_REFERENCE_PHOTOS) return references;
    }
  }
  return references;
}

/**
 * Discover rendered GPU shots and reference photos for one monument.
 *
 * @param baseDir - Repository root.
 * @param monument - Monument slug.
 * @returns Renders, references, covered view labels and missing required views.
 */
export function discoverMonumentVlmInputs(
  baseDir: string,
  monument: string,
): DiscoveredVlmInputs {
  const shots = discoverRenders(baseDir, monument);
  const renders = shots.map((shot) => shot.image);
  const references = discoverReferences(baseDir, monument);
  const renderedLabels = [...new Set(shots.flatMap((shot) => shot.labels))];
  return {
    images: [...renders, ...references],
    renders,
    references,
    renderedLabels,
    missingViews: missingRequiredVlmViews(renderedLabels),
  };
}
