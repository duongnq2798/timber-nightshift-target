#!/usr/bin/env node
/**
 * Meshy Image-to-3D generation and normalization for the two Khuê Văn Các roof
 * sculpts:
 *
 *   - roofOrnaments.glb  bờ nóc kìm nóc dragons + sun flame crest (Y = 8.13 m)
 *   - dauDao.glb         corner đầu đao finial (1.0 m long, base at origin)
 *
 * Reads MESHY_API_KEY from texture-pipeline/.env (never logged or printed).
 * Raw Meshy downloads go to texture-pipeline/SOURCES/khue-van-cac/raw-sculpts/
 * (gitignored); the normalized GLBs go to public/models/khue-van-cac/heritage/.
 *
 * Usage:
 *   node scripts/generate-kvc-roof-sculpts.mjs [--dry-run] [--from-raw]
 *     [--only roofOrnaments|dauDao] [--force]
 *
 *   --from-raw  skip the Meshy API and re-normalize the raw GLBs on disk.
 *   --force     regenerate even when a raw GLB already exists.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENV_FILE = path.join(ROOT, "texture-pipeline", ".env");
const RAW_DIR = path.join(ROOT, "texture-pipeline", "SOURCES", "khue-van-cac", "raw-sculpts");
const OUTPUT_DIR = path.join(ROOT, "public", "models", "khue-van-cac", "heritage");

const MESHY_ORIGIN = "https://api.meshy.ai/openapi";
const IMAGE_TO_3D_ENDPOINT = `${MESHY_ORIGIN}/v1/image-to-3d`;
const BALANCE_ENDPOINT = `${MESHY_ORIGIN}/v1/balance`;
const POLL_INTERVAL_MS = 5000;
const POLL_TIMEOUT_MS = 600000;

const PLASTER_BASE_COLOR = [0.86, 0.83, 0.76, 1];
const KEPT_ATTRIBUTES = new Set(["POSITION", "NORMAL", "TEXCOORD_0"]);
const PRUNE_OPTIONS = { keepAttributes: true, keepIndices: true };

/** Khuê Văn Các roof datums mirrored from model-builder/src/khue-van-cac/parts/roof.ts. */
const RIDGE_Z_M = 8.15;
const RIDGE_EMBED_M = 0.02;
/** 2.30 m spans the 1.9 m ridge and the 2.1 m cap, giving a ~0.82 m crest. */
const RIDGE_SPAN_M = 2.3;
const DAU_DAO_LENGTH_M = 1.0;

const ASSETS = [
  {
    id: "roofOrnaments",
    label: "Bờ nóc kìm nóc + mặt trời lửa thiêng",
    sourceImage:
      "/Users/tietlebaokhanh/.gemini/antigravity/brain/b3bb4443-b10e-409d-93c0-84f5b7267107/khue_van_cac_roof_ridge_crest_1797595187314.jpg",
    targetPolycount: 12000,
    maxBytes: 450 * 1024,
  },
  {
    id: "dauDao",
    label: "Đầu đao chạm nổi góc mái",
    sourceImage:
      "/Users/tietlebaokhanh/.gemini/antigravity/brain/b3bb4443-b10e-409d-93c0-84f5b7267107/khue_van_cac_dau_dao_finial_v2_1797595209219.jpg",
    targetPolycount: 3500,
    maxBytes: 150 * 1024,
  },
];

const requireFromPipeline = createRequire(path.join(ROOT, "texture-pipeline", "package.json"));

async function importPipelinePackage(name) {
  return import(pathToFileURL(requireFromPipeline.resolve(name)).href);
}

/** Parse KEY=VALUE pairs from a .env file without logging any values. */
function loadEnvFile(filePath, env = process.env) {
  if (!existsSync(filePath)) return [];
  const loaded = [];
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

function requireApiKey() {
  const key = process.env.MESHY_API_KEY;
  if (key === undefined || key.trim() === "") {
    throw new Error(
      "MESHY_API_KEY is not set. Put MESHY_API_KEY=... in texture-pipeline/.env " +
        "(gitignored) before calling the Meshy API.",
    );
  }
  return key.trim();
}

async function meshyFetch(url, apiKey, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300).replace(/\s+/g, " ");
    throw new Error(
      `Meshy request failed: HTTP ${response.status} ${response.statusText}` +
        (detail === "" ? "" : ` - ${detail}`),
    );
  }
  return response.json();
}

async function fetchBalance(apiKey) {
  const body = await meshyFetch(BALANCE_ENDPOINT, apiKey, { method: "GET" });
  if (typeof body.balance !== "number") {
    throw new Error("Meshy balance response did not include a numeric balance");
  }
  return body.balance;
}

function imageDataUrl(filePath) {
  if (!existsSync(filePath)) {
    throw new Error(`Source image not found: ${filePath}`);
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
  return `data:${mime};base64,${readFileSync(filePath).toString("base64")}`;
}

async function generateRawGlb(asset, apiKey) {
  const payload = {
    image_url: imageDataUrl(asset.sourceImage),
    ai_model: "latest",
    should_remesh: true,
    should_texture: false,
    target_polycount: asset.targetPolycount,
    topology: "triangle",
  };
  const created = await meshyFetch(IMAGE_TO_3D_ENDPOINT, apiKey, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (typeof created.result !== "string" || created.result === "") {
    throw new Error(`Meshy task creation for ${asset.id} did not return a task id`);
  }
  const taskId = created.result;
  console.log(`  task ${taskId} created; polling...`);
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  for (;;) {
    const task = await meshyFetch(`${IMAGE_TO_3D_ENDPOINT}/${taskId}`, apiKey, { method: "GET" });
    if (task.status === "SUCCEEDED") {
      const glbUrl = task.model_urls?.glb;
      if (typeof glbUrl !== "string" || glbUrl === "") {
        throw new Error(`Meshy task ${taskId} succeeded without model_urls.glb`);
      }
      const response = await fetch(glbUrl, { method: "GET" });
      if (!response.ok) {
        throw new Error(`Failed to download sculpt GLB: HTTP ${response.status}`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      mkdirSync(RAW_DIR, { recursive: true });
      const rawPath = path.join(RAW_DIR, `${asset.id}.glb`);
      writeFileSync(rawPath, bytes);
      console.log(`  raw ${path.relative(ROOT, rawPath)} (${bytes.length} B)`);
      return rawPath;
    }
    if (task.status === "FAILED" || task.status === "EXPIRED") {
      throw new Error(`Meshy task ${taskId} ${task.status}: ${task.task_error?.message ?? "no message"}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for Meshy task ${taskId}`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

function uniquePositionAccessors(doc) {
  const seen = new Set();
  const result = [];
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const position = prim.getAttribute("POSITION");
      if (position && !seen.has(position)) {
        seen.add(position);
        result.push(position);
      }
    }
  }
  return result;
}

function uniqueNormalAccessors(doc) {
  const seen = new Set();
  const result = [];
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const normal = prim.getAttribute("NORMAL");
      if (normal && !seen.has(normal)) {
        seen.add(normal);
        result.push(normal);
      }
    }
  }
  return result;
}

function stripTexturesAndAssignMaterial(doc, label) {
  const root = doc.getRoot();
  const material = doc
    .createMaterial("lime_plaster")
    .setBaseColorFactor(PLASTER_BASE_COLOR)
    .setMetallicFactor(0)
    .setRoughnessFactor(0.92);
  const meshes = root.listMeshes();
  if (meshes.length === 0) throw new Error(`${label}: GLB contains no meshes`);
  for (const mesh of meshes) {
    for (const prim of mesh.listPrimitives()) {
      if (!prim.getAttribute("POSITION")) {
        throw new Error(`${label}: mesh "${mesh.getName()}" has no POSITION attribute`);
      }
      for (const semantic of prim.listSemantics()) {
        if (!KEPT_ATTRIBUTES.has(semantic)) prim.setAttribute(semantic, null);
      }
      prim.setMaterial(material);
    }
  }
  for (const old of root.listMaterials()) {
    if (old !== material) old.dispose();
  }
  for (const texture of root.listTextures()) texture.dispose();
  for (const animation of root.listAnimations()) animation.dispose();
  for (const node of root.listNodes()) {
    node.setTranslation([0, 0, 0]);
    node.setRotation([0, 0, 0, 1]);
    node.setScale([1, 1, 1]);
  }
}

/** Local-space bounds over every POSITION accessor in the document. */
function positionBounds(doc) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const point = [0, 0, 0];
  const accessors = uniquePositionAccessors(doc);
  if (accessors.length === 0) throw new Error("sculpt has no POSITION data");
  for (const accessor of accessors) {
    for (let index = 0; index < accessor.getCount(); index += 1) {
      accessor.getElement(index, point);
      for (let axis = 0; axis < 3; axis += 1) {
        min[axis] = Math.min(min[axis], point[axis]);
        max[axis] = Math.max(max[axis], point[axis]);
      }
    }
  }
  return { min, max };
}

/** Apply a point transform and a 3x3 linear rotation (row-major) to the mesh. */
function transformGeometry(doc, transformPoint, rotateNormal) {
  const point = [0, 0, 0];
  for (const accessor of uniquePositionAccessors(doc)) {
    const array = accessor.getArray();
    if (!array) continue;
    for (let index = 0; index < accessor.getCount(); index += 1) {
      accessor.getElement(index, point);
      accessor.setElement(index, transformPoint([point[0], point[1], point[2]]));
    }
    accessor.setArray(array);
  }
  if (!rotateNormal) return;
  const normal = [0, 0, 0];
  for (const accessor of uniqueNormalAccessors(doc)) {
    const array = accessor.getArray();
    if (!array) continue;
    for (let index = 0; index < accessor.getCount(); index += 1) {
      accessor.getElement(index, normal);
      accessor.setElement(index, rotateNormal([normal[0], normal[1], normal[2]]));
    }
    accessor.setArray(array);
  }
}

function identityRotation() {
  return null;
}

function yawPiRotation() {
  return ([x, y, z]) => [-x, y, -z];
}

function yawPiPoint() {
  return ([x, y, z]) => [-x, y, -z];
}

/** 90-degree rotation about Y: (x, y, z) -> (z, y, -x). */
function yawQuarterRotation() {
  return ([x, y, z]) => [z, y, -x];
}

function yawQuarterPoint() {
  return ([x, y, z]) => [z, y, -x];
}

/** Rotation that swaps X and Z while keeping a right-handed frame: (x, y, z) -> (z, y, -x) */
function rotateXToZIfNeeded(doc, label) {
  const bounds = positionBounds(doc);
  const extent = [bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2]];
  if (extent[0] >= extent[2]) return;
  transformGeometry(doc, yawQuarterPoint(), yawQuarterRotation());
  console.log(`  ${label}: rotated 90° about Y (X was thinner than Z)`);
}

/** Scale, orient and seat the ridge crest on the CAD ridge cap. */
function normalizeRoofOrnaments(doc) {
  stripTexturesAndAssignMaterial(doc, "roofOrnaments");
  rotateXToZIfNeeded(doc, "roofOrnaments");
  const bounds = positionBounds(doc);
  const spanX = bounds.max[0] - bounds.min[0];
  const spanY = bounds.max[1] - bounds.min[1];
  if (spanX <= 0 || spanY <= 0) {
    throw new Error(`roofOrnaments: degenerate bounds ${JSON.stringify(bounds)}`);
  }
  const scale = RIDGE_SPAN_M / spanX;
  const centreX = (bounds.min[0] + bounds.max[0]) / 2;
  const centreZ = (bounds.min[2] + bounds.max[2]) / 2;
  const baseY = RIDGE_Z_M - RIDGE_EMBED_M;
  transformGeometry(
    doc,
    ([x, y, z]) => [
      (x - centreX) * scale,
      (y - bounds.min[1]) * scale + baseY,
      (z - centreZ) * scale,
    ],
    identityRotation(),
  );
  const height = spanY * scale;
  console.log(
    `  roofOrnaments: span ${RIDGE_SPAN_M.toFixed(2)} x ${height.toFixed(2)} m, ` +
      `base Y ${baseY.toFixed(2)}..${(baseY + height).toFixed(2)} m`,
  );
}

/** Highest-point X versus the base footprint, to detect a mirrored raw mesh. */
function topCentroidX(doc, minY, maxY) {
  const point = [0, 0, 0];
  let sum = 0;
  let count = 0;
  const cutoff = maxY - (maxY - minY) * 0.08;
  for (const accessor of uniquePositionAccessors(doc)) {
    for (let index = 0; index < accessor.getCount(); index += 1) {
      accessor.getElement(index, point);
      if (point[1] >= cutoff) {
        sum += point[0];
        count += 1;
      }
    }
  }
  return count === 0 ? 0 : sum / count;
}

function baseCentreX(doc, minY, maxY) {
  const point = [0, 0, 0];
  let min = Infinity;
  let max = -Infinity;
  const cutoff = minY + (maxY - minY) * 0.05;
  for (const accessor of uniquePositionAccessors(doc)) {
    for (let index = 0; index < accessor.getCount(); index += 1) {
      accessor.getElement(index, point);
      if (point[1] <= cutoff) {
        min = Math.min(min, point[0]);
        max = Math.max(max, point[0]);
      }
    }
  }
  return Number.isFinite(min) ? (min + max) / 2 : 0;
}

/** Normalize the corner finial: base flat at Y=0, root at X=0, tip +X/+Y, length 1 m. */
function normalizeDauDao(doc) {
  stripTexturesAndAssignMaterial(doc, "dauDao");
  rotateXToZIfNeeded(doc, "dauDao");
  let bounds = positionBounds(doc);
  const topX = topCentroidX(doc, bounds.min[1], bounds.max[1]);
  const baseX = baseCentreX(doc, bounds.min[1], bounds.max[1]);
  if (topX < baseX) {
    transformGeometry(doc, yawPiPoint(), yawPiRotation());
    bounds = positionBounds(doc);
    console.log("  dauDao: rotated 180° about Y so the curled tip points +X");
  }
  const spanX = bounds.max[0] - bounds.min[0];
  const spanY = bounds.max[1] - bounds.min[1];
  if (spanX <= 0 || spanY <= 0) {
    throw new Error(`dauDao: degenerate bounds ${JSON.stringify(bounds)}`);
  }
  const scale = DAU_DAO_LENGTH_M / spanX;
  const centreZ = (bounds.min[2] + bounds.max[2]) / 2;
  transformGeometry(
    doc,
    ([x, y, z]) => [
      (x - bounds.min[0]) * scale,
      (y - bounds.min[1]) * scale,
      (z - centreZ) * scale,
    ],
    identityRotation(),
  );
  console.log(
    `  dauDao: length ${DAU_DAO_LENGTH_M.toFixed(2)} m, height ${(spanY * scale).toFixed(2)} m, ` +
      `base Y 0..${(spanY * scale).toFixed(2)} m`,
  );
}

function countTriangles(doc) {
  let tris = 0;
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const indices = prim.getIndices();
      const position = prim.getAttribute("POSITION");
      if (indices) tris += indices.getCount() / 3;
      else if (position) tris += position.getCount() / 3;
    }
  }
  return Math.round(tris);
}

function ensureUVs(doc) {
  const bounds = positionBounds(doc);
  const size = [0, 1, 2].map((axis) => Math.max(bounds.max[axis] - bounds.min[axis], 1e-6));
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      if (prim.getAttribute("TEXCOORD_0")) continue;
      const position = prim.getAttribute("POSITION");
      if (!position) continue;
      const uv = [];
      const point = [0, 0, 0];
      for (let index = 0; index < position.getCount(); index += 1) {
        position.getElement(index, point);
        uv.push(
          (point[0] - bounds.min[0]) / size[0],
          (point[1] - bounds.min[1]) / size[1],
        );
      }
      prim.setAttribute("TEXCOORD_0", doc.createAccessor().setType("VEC2").setArray(new Float32Array(uv)));
    }
  }
}

async function normalizeAsset(asset, rawPath) {
  const [{ NodeIO }, { KHRONOS_EXTENSIONS }, { dedup, prune, quantize, simplify }] =
    await Promise.all([
      importPipelinePackage("@gltf-transform/core"),
      importPipelinePackage("@gltf-transform/extensions"),
      importPipelinePackage("@gltf-transform/functions"),
    ]);
  const { MeshoptSimplifier } = await importPipelinePackage("meshoptimizer");
  const io = new NodeIO().registerExtensions(KHRONOS_EXTENSIONS);
  const doc = await io.read(rawPath);
  const sourceTris = countTriangles(doc);
  if (asset.id === "roofOrnaments") {
    normalizeRoofOrnaments(doc);
  } else {
    normalizeDauDao(doc);
  }
  ensureUVs(doc);
  await doc.transform(prune(PRUNE_OPTIONS), dedup(), quantize());
  if (countTriangles(doc) > asset.targetPolycount * 1.1) {
    await MeshoptSimplifier.ready;
    await doc.transform(
      simplify({
        simplifier: MeshoptSimplifier,
        ratio: asset.targetPolycount / countTriangles(doc),
        error: 0.002,
      }),
    );
    await doc.transform(prune(PRUNE_OPTIONS), dedup());
  }
  const bytes = await io.writeBinary(doc);
  if (bytes.length > asset.maxBytes) {
    throw new Error(
      `${asset.id}: normalized GLB is ${bytes.length} B, over the ${asset.maxBytes} B budget`,
    );
  }
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const outPath = path.join(OUTPUT_DIR, `${asset.id}.glb`);
  writeFileSync(outPath, bytes);
  const bounds = positionBounds(doc);
  console.log(
    `  ${asset.id}: ${countTriangles(doc)} tris (source ${sourceTris}), ${bytes.length} B, ` +
      `bounds min [${bounds.min.map((v) => v.toFixed(2)).join(", ")}] ` +
      `max [${bounds.max.map((v) => v.toFixed(2)).join(", ")}] -> ${path.relative(ROOT, outPath)}`,
  );
}

function parseArgs(argv) {
  const options = { dryRun: false, fromRaw: false, force: false, only: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--from-raw") options.fromRaw = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--only") {
      options.only = argv[index + 1] ?? "";
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (options.only !== null) {
    const known = new Set(ASSETS.map((asset) => asset.id));
    if (!known.has(options.only)) {
      throw new Error(`Unknown asset "${options.only}"; expected ${[...known].join(" | ")}`);
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const loaded = loadEnvFile(ENV_FILE);
  if (loaded.length > 0) {
    console.log(`Loaded ${loaded.join(", ")} from texture-pipeline/.env (values not shown).`);
  }
  const assets = options.only === null ? ASSETS : ASSETS.filter((asset) => asset.id === options.only);
  if (options.dryRun) {
    console.log("Dry run (no Meshy API calls):");
    for (const asset of assets) {
      const rawPath = path.join(RAW_DIR, `${asset.id}.glb`);
      console.log(
        `- ${asset.id}: target_polycount=${asset.targetPolycount}, max ${asset.maxBytes} B, ` +
          `image=${existsSync(asset.sourceImage) ? "ok" : "MISSING"} (${asset.sourceImage}), ` +
          `raw=${existsSync(rawPath) ? "exists" : "missing"}`,
      );
    }
    return;
  }
  let apiKey = null;
  let balanceBefore = null;
  if (!options.fromRaw) {
    apiKey = requireApiKey();
    balanceBefore = await fetchBalance(apiKey);
    const balanceLabel = String(balanceBefore).replace(/[\r\n]/g, "");
    console.log(`Meshy balance before: ${balanceLabel} credits`);
  }
  for (const asset of assets) {
    console.log(`${asset.id} — ${asset.label}`);
    const rawPath = path.join(RAW_DIR, `${asset.id}.glb`);
    let inputPath = rawPath;
    if (options.fromRaw) {
      if (!existsSync(rawPath)) {
        throw new Error(`Missing raw sculpt ${rawPath}; run without --from-raw first`);
      }
    } else if (existsSync(rawPath) && !options.force) {
      console.log(`  raw exists (${path.relative(ROOT, rawPath)}); use --force to regenerate`);
    } else {
      inputPath = await generateRawGlb(asset, apiKey);
    }
    await normalizeAsset(asset, inputPath);
  }
  if (apiKey !== null && balanceBefore !== null) {
    const balanceAfter = await fetchBalance(apiKey);
    const afterLabel = String(balanceAfter).replace(/[\r\n]/g, "");
    const spentLabel = String(balanceBefore - balanceAfter).replace(/[\r\n]/g, "");
    console.log(`Meshy balance after: ${afterLabel} credits (spent ${spentLabel})`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
