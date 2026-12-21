import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { isMainModule, PROJECT_ROOT } from "./paths";
import {
  loadSculptsManifest,
  type MeshyConfig,
  type SculptEntry,
  type SculptsManifest,
} from "./sculpt-schema";

export const MESHY_API_ORIGIN = "https://api.meshy.ai/openapi";
export const IMAGE_TO_3D_ENDPOINT = `${MESHY_API_ORIGIN}/v1/image-to-3d`;
export const TEXT_TO_3D_ENDPOINT = `${MESHY_API_ORIGIN}/v2/text-to-3d`;
export const BALANCE_ENDPOINT = `${MESHY_API_ORIGIN}/v1/balance`;

export const DEFAULT_POLL_INTERVAL_MS = 5000;
export const DEFAULT_TIMEOUT_MS = 600000;

export type MeshyCliOptions = {
  monument: string;
  balance: boolean;
  dryRun: boolean;
  only: string[];
  force: boolean;
  pollIntervalMs: number;
  timeoutMs: number;
};

export type MeshyReceipt = {
  monument: string;
  sculptId: string;
  taskId: string;
  mode: MeshyConfig["mode"];
  status: "SUCCEEDED";
  bytes: number;
  timestamp: string;
};

export type MeshyDeps = {
  /** Texture-pipeline root holding SOURCES/ and work/ (defaults to PROJECT_ROOT). */
  root?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  now?: () => number;
};

type ResolvedDeps = {
  root: string;
  env: NodeJS.ProcessEnv;
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  now: () => number;
};

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parsePositiveInt(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive integer, got "${value}"`);
  }
  return parsed;
}

/** Parse the CLI flags of `meshy-sculpts.ts`. */
export function parseMeshyArgs(argv: string[]): MeshyCliOptions {
  const options: MeshyCliOptions = {
    monument: "chua-mot-cot",
    balance: false,
    dryRun: false,
    only: [],
    force: false,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--monument") {
      options.monument = requireValue(argv, index, arg);
      index += 1;
    } else if (arg.startsWith("--monument=")) {
      options.monument = arg.slice("--monument=".length);
      if (options.monument === "") throw new Error("--monument requires a value");
    } else if (arg === "--balance") {
      options.balance = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--force") {
      options.force = true;
    } else if (arg === "--only") {
      options.only.push(...splitOnly(requireValue(argv, index, arg)));
      index += 1;
    } else if (arg.startsWith("--only=")) {
      options.only.push(...splitOnly(arg.slice("--only=".length)));
    } else if (arg === "--poll-interval-ms") {
      options.pollIntervalMs = parsePositiveInt(
        requireValue(argv, index, arg),
        arg,
      );
      index += 1;
    } else if (arg.startsWith("--poll-interval-ms=")) {
      options.pollIntervalMs = parsePositiveInt(
        arg.slice("--poll-interval-ms=".length),
        "--poll-interval-ms",
      );
    } else if (arg === "--timeout-ms") {
      options.timeoutMs = parsePositiveInt(requireValue(argv, index, arg), arg);
      index += 1;
    } else if (arg.startsWith("--timeout-ms=")) {
      options.timeoutMs = parsePositiveInt(
        arg.slice("--timeout-ms=".length),
        "--timeout-ms",
      );
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function splitOnly(value: string): string[] {
  const ids = value
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  if (ids.length === 0) throw new Error("--only requires a sculpt id");
  return ids;
}

/**
 * Load KEY=VALUE pairs from a `.env` file into `env` without overriding keys
 * already set. Returns the names loaded (never the values).
 */
export function loadEnvFile(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (!existsSync(filePath)) return [];
  const loaded: string[] = [];
  for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const assignment = line.startsWith("export ") ? line.slice(7) : line;
    const equals = assignment.indexOf("=");
    if (equals <= 0) continue;
    const key = assignment.slice(0, equals).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (env[key] !== undefined) continue;
    let value = assignment.slice(equals + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
    loaded.push(key);
  }
  return loaded;
}

function resolveDeps(deps: MeshyDeps): ResolvedDeps {
  return {
    root: deps.root ?? PROJECT_ROOT,
    env: deps.env ?? process.env,
    fetchImpl: deps.fetchImpl ?? fetch,
    sleep:
      deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    log: deps.log ?? ((line) => console.log(line.replace(/[\r\n]+/g, " "))),
    now: deps.now ?? (() => Date.now()),
  };
}

function requireApiKey(env: NodeJS.ProcessEnv): string {
  const key = env.MESHY_API_KEY;
  if (key === undefined || key.trim() === "") {
    throw new Error(
      "MESHY_API_KEY is not set. Put MESHY_API_KEY=... in texture-pipeline/.env " +
        "(gitignored) or export it before running a Meshy API command.",
    );
  }
  return key.trim();
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const text = (await response.text()).slice(0, 300);
    return text.replace(/\s+/g, " ").trim();
  } catch {
    return "";
  }
}

async function meshyFetch(
  fetchImpl: typeof fetch,
  url: string,
  apiKey: string,
  init: RequestInit = {},
): Promise<unknown> {
  const response = await fetchImpl(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if (!response.ok) {
    const detail = await readErrorMessage(response);
    throw new Error(
      `Meshy request failed: HTTP ${response.status} ${response.statusText}` +
        (detail === "" ? "" : ` - ${detail}`),
    );
  }
  return response.json();
}

/** Fetch the remaining Meshy credit balance. */
export async function fetchBalance(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const body = (await meshyFetch(fetchImpl, BALANCE_ENDPOINT, apiKey, {
    method: "GET",
  })) as { balance?: unknown };
  if (typeof body.balance !== "number") {
    throw new Error("Meshy balance response did not include a numeric balance");
  }
  return body.balance;
}

/** Encode a local reference image as a data URL, or pass an https URL through. */
export function resolveImageUrl(imagePath: string, root: string): string {
  if (/^https?:\/\//i.test(imagePath)) return imagePath;
  const absolute = path.isAbsolute(imagePath)
    ? imagePath
    : path.join(root, imagePath);
  const mime = IMAGE_MIME_BY_EXT[path.extname(absolute).toLowerCase()];
  if (mime === undefined) {
    throw new Error(
      `Unsupported reference image "${imagePath}": expected .jpg, .jpeg, .png or .webp`,
    );
  }
  if (!existsSync(absolute)) {
    throw new Error(`Reference image not found: ${absolute}`);
  }
  const encoded = readFileSync(absolute).toString("base64");
  return `data:${mime};base64,${encoded}`;
}

/** Request body for POST /openapi/v1/image-to-3d. */
export function buildImageTo3dPayload(
  entry: SculptEntry,
  root: string,
): Record<string, unknown> {
  const { meshy } = entry;
  if (meshy.imagePath === undefined) {
    throw new Error(
      `Sculpt "${entry.id}" uses image-to-3d and requires meshy.imagePath`,
    );
  }
  return {
    image_url: resolveImageUrl(meshy.imagePath, root),
    ai_model: meshy.aiModel,
    should_remesh: meshy.shouldRemesh,
    should_texture: meshy.shouldTexture,
    target_polycount: meshy.targetPolycount,
    topology: meshy.topology,
  };
}

/** Request body for POST /openapi/v2/text-to-3d (preview mode). */
export function buildTextTo3dPayload(
  entry: SculptEntry,
): Record<string, unknown> {
  const { meshy } = entry;
  if (meshy.prompt === undefined) {
    throw new Error(
      `Sculpt "${entry.id}" uses text-to-3d and requires meshy.prompt`,
    );
  }
  return {
    mode: "preview",
    prompt: meshy.prompt,
    ai_model: meshy.aiModel,
    should_remesh: meshy.shouldRemesh,
    target_polycount: meshy.targetPolycount,
    topology: meshy.topology,
  };
}

/** Endpoint that creates and polls a task for one sculpt. */
export function endpointForMode(mode: MeshyConfig["mode"]): string {
  return mode === "image-to-3d" ? IMAGE_TO_3D_ENDPOINT : TEXT_TO_3D_ENDPOINT;
}

export type SculptPlanItem = {
  id: string;
  sourceFile: string;
  targetPath: string;
  exists: boolean;
  action: "skip" | "generate";
  mode: MeshyConfig["mode"];
  endpoint: string;
  targetPolycount: number;
  aiModel: string;
  imagePath: string | null;
  imageExists: boolean | null;
};

function selectEntries(
  manifest: SculptsManifest,
  only: string[],
): SculptEntry[] {
  if (only.length === 0) return manifest.sculpts;
  const known = new Set(manifest.sculpts.map((entry) => entry.id));
  for (const id of only) {
    if (!known.has(id)) {
      throw new Error(
        `Unknown sculpt id "${id}"; known sculpts: ${[...known].join(", ")}`,
      );
    }
  }
  const wanted = new Set(only);
  return manifest.sculpts.filter((entry) => wanted.has(entry.id));
}

function imageExistsFor(entry: SculptEntry, root: string): boolean | null {
  const imagePath = entry.meshy.imagePath;
  if (imagePath === undefined) return null;
  if (/^https?:\/\//i.test(imagePath)) return true;
  const absolute = path.isAbsolute(imagePath)
    ? imagePath
    : path.join(root, imagePath);
  return existsSync(absolute);
}

/** Build the skip/generate plan for every selected sculpt (no network). */
export function buildSculptPlan(
  manifest: SculptsManifest,
  options: MeshyCliOptions,
  root: string = PROJECT_ROOT,
): SculptPlanItem[] {
  const rawDir = path.join(root, "SOURCES", options.monument, "raw-sculpts");
  return selectEntries(manifest, options.only).map((entry) => {
    const targetPath = path.join(rawDir, entry.sourceFile);
    const exists = existsSync(targetPath);
    return {
      id: entry.id,
      sourceFile: entry.sourceFile,
      targetPath,
      exists,
      action: exists && !options.force ? "skip" : "generate",
      mode: entry.meshy.mode,
      endpoint: endpointForMode(entry.meshy.mode),
      targetPolycount: entry.meshy.targetPolycount,
      aiModel: entry.meshy.aiModel,
      imagePath: entry.meshy.imagePath ?? null,
      imageExists: imageExistsFor(entry, root),
    };
  });
}

type TaskStatusResponse = {
  id?: string;
  status?: string;
  model_urls?: { glb?: string };
  task_error?: { message?: string };
};

async function pollTask(
  fetchImpl: typeof fetch,
  endpoint: string,
  taskId: string,
  apiKey: string,
  options: MeshyCliOptions,
  deps: ResolvedDeps,
): Promise<string> {
  const deadline = deps.now() + options.timeoutMs;
  for (;;) {
    const task = (await meshyFetch(
      fetchImpl,
      `${endpoint}/${taskId}`,
      apiKey,
      { method: "GET" },
    )) as TaskStatusResponse;
    if (task.status === "SUCCEEDED") {
      const glb = task.model_urls?.glb;
      if (typeof glb !== "string" || glb === "") {
        throw new Error(`Meshy task ${taskId} succeeded without model_urls.glb`);
      }
      return glb;
    }
    if (task.status === "FAILED" || task.status === "EXPIRED") {
      const reason = task.task_error?.message ?? "no task_error message";
      throw new Error(`Meshy task ${taskId} ${task.status}: ${reason}`);
    }
    if (deps.now() >= deadline) {
      throw new Error(
        `Timed out after ${options.timeoutMs} ms waiting for Meshy task ${taskId}`,
      );
    }
    await deps.sleep(options.pollIntervalMs);
  }
}

async function downloadGlb(
  fetchImpl: typeof fetch,
  url: string,
): Promise<Uint8Array> {
  const response = await fetchImpl(url, { method: "GET" });
  if (!response.ok) {
    throw new Error(
      `Failed to download sculpt GLB: HTTP ${response.status} ${response.statusText}`,
    );
  }
  return new Uint8Array(await response.arrayBuffer());
}

function writeFileAtomic(filePath: string, data: Uint8Array): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  writeFileSync(tempPath, data);
  renameSync(tempPath, filePath);
}

function readReceipts(filePath: string): MeshyReceipt[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return Array.isArray(parsed) ? (parsed as MeshyReceipt[]) : [];
  } catch {
    return [];
  }
}

function recordReceipt(filePath: string, receipt: MeshyReceipt): void {
  const others = readReceipts(filePath).filter(
    (entry) => entry.sculptId !== receipt.sculptId,
  );
  writeFileAtomic(
    filePath,
    new TextEncoder().encode(
      `${JSON.stringify([...others, receipt], null, 2)}\n`,
    ),
  );
}

async function generateSculpt(
  entry: SculptEntry,
  options: MeshyCliOptions,
  deps: ResolvedDeps,
  apiKey: string,
): Promise<MeshyReceipt> {
  const endpoint = endpointForMode(entry.meshy.mode);
  const payload =
    entry.meshy.mode === "image-to-3d"
      ? buildImageTo3dPayload(entry, deps.root)
      : buildTextTo3dPayload(entry);
  const created = (await meshyFetch(deps.fetchImpl, endpoint, apiKey, {
    method: "POST",
    body: JSON.stringify(payload),
  })) as { result?: unknown };
  if (typeof created.result !== "string" || created.result === "") {
    throw new Error(
      `Meshy task creation for "${entry.id}" did not return a task id`,
    );
  }
  const taskId = created.result;
  const glbUrl = await pollTask(
    deps.fetchImpl,
    endpoint,
    taskId,
    apiKey,
    options,
    deps,
  );
  const bytes = await downloadGlb(deps.fetchImpl, glbUrl);
  const targetPath = path.join(
    deps.root,
    "SOURCES",
    options.monument,
    "raw-sculpts",
    entry.sourceFile,
  );
  writeFileAtomic(targetPath, bytes);
  const receipt: MeshyReceipt = {
    monument: options.monument,
    sculptId: entry.id,
    taskId,
    mode: entry.meshy.mode,
    status: "SUCCEEDED",
    bytes: bytes.length,
    timestamp: new Date(deps.now()).toISOString(),
  };
  const receiptFile = path.join(
    deps.root,
    "work",
    options.monument,
    "meshy-receipts.json",
  );
  recordReceipt(receiptFile, receipt);
  return receipt;
}

function printDryRunPlan(
  monument: string,
  plan: SculptPlanItem[],
  log: (line: string) => void,
): void {
  log(`Meshy sculpt plan for ${monument} (dry run; no API calls):`);
  for (const item of plan) {
    const ref =
      item.imagePath === null
        ? ""
        : ` ref=${item.imageExists === true ? "ok" : "MISSING"} (${item.imagePath})`;
    log(
      `- ${item.id}: ${item.action} -> ${item.sourceFile} ` +
        `[mode=${item.mode} endpoint=${item.endpoint} ` +
        `aiModel=${item.aiModel} targetPolycount=${item.targetPolycount}]` +
        `${ref}${item.exists ? " (exists)" : " (missing)"}`,
    );
  }
  const generateCount = plan.filter((item) => item.action === "generate").length;
  log(
    `Summary: ${plan.length} sculpt(s), ${generateCount} to generate, ` +
      `${plan.length - generateCount} to skip.`,
  );
}

/** Run the Meshy CLI with injectable deps; returns the process exit code. */
export async function runMeshyCli(
  options: MeshyCliOptions,
  depsInput: MeshyDeps = {},
): Promise<number> {
  const deps = resolveDeps(depsInput);
  if (options.balance) {
    const apiKey = requireApiKey(deps.env);
    const balance = await fetchBalance(apiKey, deps.fetchImpl);
    deps.log(`Meshy credit balance: ${balance}`);
    return 0;
  }
  const manifestPath = path.join(
    deps.root,
    "SOURCES",
    options.monument,
    "sculpts.yaml",
  );
  const manifest = loadSculptsManifest(manifestPath);
  const plan = buildSculptPlan(manifest, options, deps.root);
  if (options.dryRun) {
    printDryRunPlan(options.monument, plan, deps.log);
    return 0;
  }
  const apiKey = requireApiKey(deps.env);
  const entries = selectEntries(manifest, options.only);
  for (const entry of entries) {
    const item = plan.find((candidate) => candidate.id === entry.id);
    if (item?.action === "skip") {
      deps.log(
        `skip ${entry.id}: ${entry.sourceFile} already exists ` +
          "(use --force to regenerate)",
      );
      continue;
    }
    deps.log(`generate ${entry.id} via ${endpointForMode(entry.meshy.mode)}...`);
    const receipt = await generateSculpt(entry, options, deps, apiKey);
    deps.log(
      `saved ${entry.id}: ${receipt.bytes} bytes (task ${receipt.taskId})`,
    );
  }
  return 0;
}

async function main(): Promise<void> {
  const options = parseMeshyArgs(process.argv.slice(2));
  loadEnvFile(path.join(PROJECT_ROOT, ".env"));
  const code = await runMeshyCli(options);
  if (code !== 0) process.exitCode = code;
}

if (isMainModule(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
