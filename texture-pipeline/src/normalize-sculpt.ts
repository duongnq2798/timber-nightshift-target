import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  Document,
  NodeIO,
  type Accessor,
  type Mesh,
  type Scene,
  type vec3,
} from "@gltf-transform/core";
import { KHRONOS_EXTENSIONS } from "@gltf-transform/extensions";
import { dedup, getBounds, prune, quantize, simplify } from "@gltf-transform/functions";
import { MeshoptSimplifier } from "meshoptimizer";
import {
  isMainModule,
  parseMonumentArg,
  PROJECT_ROOT,
  rawSculptDir,
  sculptReportPath,
  sculptsOutDir,
  sculptsYamlPath,
} from "./paths";
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_SIMPLIFY_TRIGGER_BYTES,
  loadSculptsManifest,
  type AnchorPlacement,
  type CornersPlacement,
  type Placement,
  type SculptEntry,
  type SculptsManifest,
} from "./sculpt-schema";

export type SculptName = string;
export type Vec3 = [number, number, number];
export type SculptBounds = { min: Vec3; max: Vec3 };

/** Both heritage sculpts of Chùa Một Cột, in report order (kept for back-compat). */
export const SCULPT_NAMES: readonly SculptName[] = ["ridgeOrnament", "dauDao"];
/** Single semantic material slot assigned to every normalized sculpt. */
export const SCULPT_MATERIAL_NAME = "lime_plaster";
/** Hard cap on every normalized GLB (500 KB). */
export const MAX_OUTPUT_BYTES = DEFAULT_MAX_OUTPUT_BYTES;
/** Quantized files above this size trigger meshoptimizer simplification. */
export const SIMPLIFY_TRIGGER_BYTES = DEFAULT_SIMPLIFY_TRIGGER_BYTES;

/** Target X length of the ridge ornament, matching the CAD part (2.50 m). */
export const RIDGE_LENGTH_M = 2.5;
/** Ridge base Y, embedded 1.5 cm below the 7.90 m CAD ridge base. */
export const RIDGE_MIN_Y_M = 7.885;
/** Ridge triangle target when simplification is needed (18k–22k band). */
export const RIDGE_TARGET_TRIS = 18000;

/** Target height of one corner finial, matching the 0.72 m CAD finial. */
export const DAODAO_HEIGHT_M = 0.76;
/** Corner centre distance on both X and Z: roofEaveHalf 2.1 - cap inset 0.04. */
export const DAODAO_CORNER_CENTRE_M = 2.06;
/** Finial base Y, embedded 1.5 cm below the 6.94 m CAD roof corner cap. */
export const DAODAO_BASE_Y_M = 6.925;
/** The four roof corners as (signX, signZ) pairs. */
export const DAODAO_CORNERS: readonly { sx: number; sz: number }[] = [
  { sx: 1, sz: 1 },
  { sx: 1, sz: -1 },
  { sx: -1, sz: 1 },
  { sx: -1, sz: -1 },
];

const KEPT_ATTRIBUTES = new Set(["POSITION", "NORMAL", "TEXCOORD_0"]);
/** Prune options that keep UVs even though lime_plaster has no texture maps. */
const PRUNE_OPTIONS = { keepAttributes: true, keepIndices: true } as const;
const BASE_SLICE_FRACTION = 0.02;
const SIMPLIFY_ERROR = 0.002;
const PLASTER_BASE_COLOR: [number, number, number, number] = [0.86, 0.83, 0.76, 1];

export type SculptReportEntry = {
  name: SculptName;
  sourceFile: string;
  outputFile: string;
  bytes: number;
  tris: number;
  verts: number;
  sourceTris: number;
  sourceVerts: number;
  bounds: SculptBounds;
  material: string;
  hasUV: boolean;
  nodes: number;
  simplificationRatio: number | null;
};

export type SculptReport = {
  monument: string;
  maxOutputBytes: number;
  sculpts: SculptReportEntry[];
};

export type NormalizeSculptOptions = {
  /** Path recorded in the report (relative to texture-pipeline/). */
  sourceFile: string;
  /** Path recorded in the report (relative to texture-pipeline/). */
  outputFile: string;
};

export type NormalizeResult = {
  bytes: Uint8Array;
  report: SculptReportEntry;
};

export type SculptStats = {
  tris: number;
  verts: number;
  bounds: SculptBounds;
  material: string;
  hasUV: boolean;
  nodes: number;
};

export type CornerNodeSpec = {
  id: string;
  cornerCentreM: number;
  baseYM: number;
  corners: readonly { sx: number; sz: number }[];
};

function createIO(): NodeIO {
  return new NodeIO().registerExtensions(KHRONOS_EXTENSIONS);
}

/** Parse GLB bytes into an in-memory glTF-Transform Document. */
export async function readSculptGlb(bytes: Uint8Array): Promise<Document> {
  return createIO().readBinary(bytes);
}

/** Serialize an in-memory Document to GLB bytes (KHRONOS extensions registered). */
export async function writeSculptGlb(doc: Document): Promise<Uint8Array> {
  return createIO().writeBinary(doc);
}

/** Throw when a normalized GLB exceeds the hard size cap (default 500 KB). */
export function assertOutputSize(
  bytes: Uint8Array,
  label: string,
  maxBytes: number = MAX_OUTPUT_BYTES,
): void {
  if (bytes.length > maxBytes) {
    throw new Error(
      `${label}: normalized GLB is ${bytes.length} bytes, over the ${maxBytes}-byte ` +
        `(${Math.round(maxBytes / 1024)} KB) budget; lower the simplify target or simplify the source mesh`,
    );
  }
}

/**
 * Remove every embedded image/texture/sampler, drop non-essential vertex
 * attributes (keeping POSITION, NORMAL and TEXCOORD_0) and assign the single
 * shared material to every primitive.
 *
 * @throws Error when a primitive has no POSITION or no TEXCOORD_0 UVs.
 */
export function stripTexturesAndAssignMaterial(
  doc: Document,
  label: string,
  materialName: string = SCULPT_MATERIAL_NAME,
): void {
  const root = doc.getRoot();
  const material = doc
    .createMaterial(materialName)
    .setBaseColorFactor(PLASTER_BASE_COLOR)
    .setMetallicFactor(0)
    .setRoughnessFactor(0.92);
  const meshes = root.listMeshes();
  if (meshes.length === 0) throw new Error(`${label}: GLB contains no meshes`);
  for (const mesh of meshes) {
    const meshName = mesh.getName() || "(unnamed)";
    for (const prim of mesh.listPrimitives()) {
      if (!prim.getAttribute("POSITION")) {
        throw new Error(`${label}: mesh "${meshName}" has no POSITION attribute`);
      }
      if (!prim.getAttribute("TEXCOORD_0")) {
        throw new Error(
          `${label}: mesh "${meshName}" has no TEXCOORD_0 UVs; ` +
            `re-export the sculpt from Meshy with UVs enabled`,
        );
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
}

function uniquePositionAccessors(doc: Document): Accessor[] {
  const seen = new Set<Accessor>();
  const result: Accessor[] = [];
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

function transformPositions(doc: Document, fn: (point: Vec3) => Vec3): void {
  const point: Vec3 = [0, 0, 0];
  for (const accessor of uniquePositionAccessors(doc)) {
    const array = accessor.getArray();
    if (!array) continue;
    for (let index = 0; index < accessor.getCount(); index += 1) {
      accessor.getElement(index, point);
      accessor.setElement(index, fn([point[0], point[1], point[2]]));
    }
    accessor.setArray(array);
  }
}

/** Local-space bounds over every POSITION accessor in the document. */
export function positionBounds(doc: Document): SculptBounds {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const point: Vec3 = [0, 0, 0];
  const accessors = uniquePositionAccessors(doc);
  if (accessors.length === 0) throw new Error("sculpt has no POSITION data");
  for (const accessor of accessors) {
    for (let index = 0; index < accessor.getCount(); index += 1) {
      accessor.getElement(index, point);
      for (let axis = 0; axis < 3; axis += 1) {
        min[axis] = Math.min(min[axis] ?? 0, point[axis] ?? 0);
        max[axis] = Math.max(max[axis] ?? 0, point[axis] ?? 0);
      }
    }
  }
  return { min, max };
}

/**
 * Centre the ridge on X=0/Z=0, scale uniformly so X spans `targetLengthM`,
 * then lift so its base sits at Y = `minYM`.
 */
export function normalizeRidgeGeometry(
  doc: Document,
  targetLengthM: number = RIDGE_LENGTH_M,
  minYM: number = RIDGE_MIN_Y_M,
  label: string = "ridgeOrnament",
): void {
  const bounds = positionBounds(doc);
  const lengthX = bounds.max[0] - bounds.min[0];
  const heightY = bounds.max[1] - bounds.min[1];
  if (lengthX <= 0 || heightY <= 0) {
    throw new Error(`${label}: degenerate bounds ${JSON.stringify(bounds)}`);
  }
  const scale = targetLengthM / lengthX;
  const centreX = (bounds.min[0] + bounds.max[0]) / 2;
  const centreZ = (bounds.min[2] + bounds.max[2]) / 2;
  transformPositions(doc, ([x, y, z]) => [
    (x - centreX) * scale,
    (y - bounds.min[1]) * scale + minYM,
    (z - centreZ) * scale,
  ]);
}

function baseSliceCentre(
  doc: Document,
  sliceTop: number,
  label: string = "dauDao",
): { x: number; z: number } {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const point: Vec3 = [0, 0, 0];
  for (const accessor of uniquePositionAccessors(doc)) {
    for (let index = 0; index < accessor.getCount(); index += 1) {
      accessor.getElement(index, point);
      if (point[1] > sliceTop) continue;
      minX = Math.min(minX, point[0]);
      maxX = Math.max(maxX, point[0]);
      minZ = Math.min(minZ, point[2]);
      maxZ = Math.max(maxZ, point[2]);
    }
  }
  if (!Number.isFinite(minX)) {
    throw new Error(
      `${label}: no vertices found in the lowest 2% Y slice for the base centre`,
    );
  }
  return { x: (minX + maxX) / 2, z: (minZ + maxZ) / 2 };
}

/**
 * Centre the mesh on its square base (lowest 2% Y slice), put the base at
 * Y=0 and scale uniformly so the mesh is `targetHeightM` tall.
 */
export function normalizeDauDaoGeometry(
  doc: Document,
  targetHeightM: number = DAODAO_HEIGHT_M,
  label: string = "dauDao",
): void {
  const bounds = positionBounds(doc);
  const heightY = bounds.max[1] - bounds.min[1];
  if (heightY <= 0) {
    throw new Error(`${label}: degenerate bounds ${JSON.stringify(bounds)}`);
  }
  const base = baseSliceCentre(
    doc,
    bounds.min[1] + heightY * BASE_SLICE_FRACTION,
    label,
  );
  const scale = targetHeightM / heightY;
  transformPositions(doc, ([x, y, z]) => [
    (x - base.x) * scale,
    (y - bounds.min[1]) * scale,
    (z - base.z) * scale,
  ]);
}

/**
 * Yaw around glTF +Y (radians) that turns the mesh's +X curl direction onto
 * the outward diagonal (sx, sz) / sqrt(2) of one roof corner.
 *
 * Rotating +X by theta around +Y gives (cos theta, 0, -sin theta), so
 * theta = atan2(-sz, sx).
 */
export function cornerYaw(sx: number, sz: number): number {
  return Math.atan2(-sz, sx);
}

function yawQuaternion(yawRad: number): [number, number, number, number] {
  return [0, Math.sin(yawRad / 2), 0, Math.cos(yawRad / 2)];
}

function requireSingleMesh(doc: Document, id: string): Mesh {
  const meshes = doc.getRoot().listMeshes();
  if (meshes.length !== 1) {
    throw new Error(
      `${id}: expected exactly 1 mesh before placement, found ${meshes.length}`,
    );
  }
  const mesh = meshes[0];
  if (!mesh) throw new Error(`${id}: mesh missing`);
  return mesh;
}

function clearSceneNodes(doc: Document): Scene {
  const root = doc.getRoot();
  const existing = root.getDefaultScene() ?? root.listScenes()[0] ?? null;
  const scene = existing ?? doc.createScene("Scene");
  for (const node of [...root.listNodes()]) {
    node.setMesh(null);
    node.dispose();
  }
  if (existing === null) root.setDefaultScene(scene);
  return scene;
}

const DEFAULT_CORNER_NODE_SPEC: CornerNodeSpec = {
  id: "dauDao",
  cornerCentreM: DAODAO_CORNER_CENTRE_M,
  baseYM: DAODAO_BASE_Y_M,
  corners: DAODAO_CORNERS,
};

/** Replace the scene contents with corner nodes sharing the one mesh. */
export function createDauDaoCorners(
  doc: Document,
  spec: CornerNodeSpec = DEFAULT_CORNER_NODE_SPEC,
): void {
  const mesh = requireSingleMesh(doc, spec.id);
  const scene = clearSceneNodes(doc);
  for (const { sx, sz } of spec.corners) {
    const theta = cornerYaw(sx, sz);
    const label = `${sx > 0 ? "pos" : "neg"}X_${sz > 0 ? "pos" : "neg"}Z`;
    const node = doc
      .createNode(`${spec.id}_${label}`)
      .setMesh(mesh)
      .setTranslation([
        sx * spec.cornerCentreM,
        spec.baseYM,
        sz * spec.cornerCentreM,
      ])
      .setRotation(yawQuaternion(theta));
    scene.addChild(node);
  }
}

/** Normalize the base/height then place one mesh node at an anchor point. */
export function normalizeAnchorGeometry(
  doc: Document,
  placement: AnchorPlacement,
  id: string,
): void {
  normalizeDauDaoGeometry(doc, placement.targetHeightM, id);
  const mesh = requireSingleMesh(doc, id);
  const scene = clearSceneNodes(doc);
  const yawRad = ((placement.rotationYDeg ?? 0) * Math.PI) / 180;
  const node = doc
    .createNode(id)
    .setMesh(mesh)
    .setTranslation(placement.position)
    .setRotation(yawQuaternion(yawRad));
  scene.addChild(node);
}

function countTriangles(doc: Document): number {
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

function countVertices(doc: Document): number {
  let verts = 0;
  for (const accessor of uniquePositionAccessors(doc)) verts += accessor.getCount();
  return verts;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function roundVec(vector: readonly number[]): Vec3 {
  return [round3(vector[0] ?? 0), round3(vector[1] ?? 0), round3(vector[2] ?? 0)];
}

/** Topology, world bounds and material summary of a normalized Document. */
export function measureSculpt(doc: Document): SculptStats {
  const root = doc.getRoot();
  let hasUV = true;
  for (const mesh of root.listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      if (!prim.getAttribute("TEXCOORD_0")) hasUV = false;
    }
  }
  const scene = root.getDefaultScene() ?? root.listScenes()[0] ?? null;
  const bounds = scene ? getBounds(scene) : null;
  const materialNames = root.listMaterials().map((material) => material.getName());
  return {
    tris: countTriangles(doc),
    verts: countVertices(doc),
    bounds: {
      min: roundVec(bounds ? bounds.min : [0, 0, 0]),
      max: roundVec(bounds ? bounds.max : [0, 0, 0]),
    },
    material: materialNames.join(",") || "(none)",
    hasUV,
    nodes: root.listNodes().length,
  };
}

async function simplifyDocument(doc: Document, targetTris: number): Promise<number | null> {
  const before = countTriangles(doc);
  if (before <= targetTris) return null;
  await MeshoptSimplifier.ready;
  const ratio = targetTris / before;
  await doc.transform(
    simplify({ simplifier: MeshoptSimplifier, ratio, error: SIMPLIFY_ERROR }),
  );
  return ratio;
}

export type OptimizeOptions = {
  label: string;
  /** When set and the quantized GLB exceeds the trigger size, simplify to this count. */
  simplifyTargetTris?: number;
  simplifyTriggerBytes?: number;
  maxOutputBytes?: number;
};

export type OptimizedSculpt = {
  bytes: Uint8Array;
  simplificationRatio: number | null;
};

/**
 * Run prune/dedup/quantize, simplify with meshoptimizer only when the
 * quantized GLB is still over the trigger size, and enforce the hard cap.
 */
export async function optimizeSculpt(
  doc: Document,
  options: OptimizeOptions,
): Promise<OptimizedSculpt> {
  const triggerBytes = options.simplifyTriggerBytes ?? SIMPLIFY_TRIGGER_BYTES;
  const maxBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  await doc.transform(prune(PRUNE_OPTIONS), dedup(), quantize());
  let bytes = await writeSculptGlb(doc);
  let simplificationRatio: number | null = null;
  if (
    options.simplifyTargetTris !== undefined &&
    bytes.length > triggerBytes
  ) {
    simplificationRatio = await simplifyDocument(doc, options.simplifyTargetTris);
    if (simplificationRatio !== null) {
      await doc.transform(prune(PRUNE_OPTIONS), dedup());
      bytes = await writeSculptGlb(doc);
    }
  }
  assertOutputSize(bytes, options.label, maxBytes);
  return { bytes, simplificationRatio };
}

function buildReportEntry(
  doc: Document,
  name: SculptName,
  options: NormalizeSculptOptions,
  source: { tris: number; verts: number },
  optimized: OptimizedSculpt,
): SculptReportEntry {
  const stats = measureSculpt(doc);
  return {
    name,
    sourceFile: options.sourceFile,
    outputFile: options.outputFile,
    bytes: optimized.bytes.length,
    tris: stats.tris,
    verts: stats.verts,
    sourceTris: source.tris,
    sourceVerts: source.verts,
    bounds: stats.bounds,
    material: stats.material,
    hasUV: stats.hasUV,
    nodes: stats.nodes,
    simplificationRatio: optimized.simplificationRatio,
  };
}

/** Apply a declarative placement block to a stripped, in-memory sculpt. */
export function applyPlacement(
  doc: Document,
  placement: Placement,
  id: string,
): void {
  if (placement.kind === "ridge") {
    normalizeRidgeGeometry(doc, placement.targetLengthM, placement.minYM, id);
    return;
  }
  if (placement.kind === "corners") {
    normalizeDauDaoGeometry(doc, placement.targetHeightM, id);
    const spec: CornersPlacement = placement;
    createDauDaoCorners(doc, {
      id,
      cornerCentreM: spec.cornerCentreM,
      baseYM: spec.baseYM,
      corners: spec.corners,
    });
    return;
  }
  normalizeAnchorGeometry(doc, placement, id);
}

export type SculptLimits = {
  simplifyTriggerBytes?: number;
  maxOutputBytes?: number;
};

/** Strip, place, optimize and report one manifest-driven sculpt entry. */
export async function normalizeSculptEntry(
  doc: Document,
  entry: SculptEntry,
  options: NormalizeSculptOptions,
  limits: SculptLimits = {},
): Promise<NormalizeResult> {
  const source = { tris: countTriangles(doc), verts: countVertices(doc) };
  stripTexturesAndAssignMaterial(doc, entry.id, entry.material);
  applyPlacement(doc, entry.placement, entry.id);
  const optimized = await optimizeSculpt(doc, {
    label: entry.id,
    simplifyTargetTris: entry.simplifyTargetTris ?? undefined,
    simplifyTriggerBytes: limits.simplifyTriggerBytes,
    maxOutputBytes: limits.maxOutputBytes,
  });
  return {
    bytes: optimized.bytes,
    report: buildReportEntry(doc, entry.id, options, source, optimized),
  };
}

function ridgeEntry(): SculptEntry {
  return {
    id: "ridgeOrnament",
    sourceFile: "ridgeOrnament.glb",
    material: SCULPT_MATERIAL_NAME,
    simplifyTargetTris: RIDGE_TARGET_TRIS,
    meshy: {
      mode: "image-to-3d",
      aiModel: "latest",
      shouldRemesh: true,
      shouldTexture: false,
      targetPolycount: 30000,
      topology: "triangle",
    },
    placement: {
      kind: "ridge",
      targetLengthM: RIDGE_LENGTH_M,
      minYM: RIDGE_MIN_Y_M,
    },
  };
}

function dauDaoEntry(): SculptEntry {
  return {
    id: "dauDao",
    sourceFile: "dauDao.glb",
    material: SCULPT_MATERIAL_NAME,
    simplifyTargetTris: null,
    meshy: {
      mode: "image-to-3d",
      aiModel: "latest",
      shouldRemesh: true,
      shouldTexture: false,
      targetPolycount: 30000,
      topology: "triangle",
    },
    placement: {
      kind: "corners",
      targetHeightM: DAODAO_HEIGHT_M,
      cornerCentreM: DAODAO_CORNER_CENTRE_M,
      baseYM: DAODAO_BASE_Y_M,
      corners: [...DAODAO_CORNERS],
    },
  };
}

/** Strip, normalize to the CAD ridge envelope and optimize a ridge ornament. */
export async function normalizeRidgeOrnament(
  doc: Document,
  options: NormalizeSculptOptions,
): Promise<NormalizeResult> {
  return normalizeSculptEntry(doc, ridgeEntry(), options);
}

/** Strip, normalize the finial base and replicate it on the four roof corners. */
export async function normalizeDauDao(
  doc: Document,
  options: NormalizeSculptOptions,
): Promise<NormalizeResult> {
  return normalizeSculptEntry(doc, dauDaoEntry(), options);
}

/** Resolve the raw sculpt GLB, preferring the Meshy `_low_poly` download. */
export function resolveSculptInput(
  monument: string,
  name: SculptName,
  directory: string = rawSculptDir(monument),
): string {
  const stem = name.endsWith(".glb") ? name.slice(0, -4) : name;
  const sourceFile = name.endsWith(".glb") ? name : `${name}.glb`;
  const candidates = [
    path.join(directory, `${stem}_low_poly.glb`),
    path.join(directory, sourceFile),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Missing raw sculpt for ${name}: expected ${candidates.join(" or ")}. ` +
      `Download the Meshy GLB into ${directory} (see raw-sculpts/README.md), then rerun ` +
      `"make sculpts"`,
  );
}

function limitsFromManifest(manifest: SculptsManifest): SculptLimits {
  return {
    simplifyTriggerBytes: manifest.simplifyTriggerBytes,
    maxOutputBytes: manifest.maxOutputBytes,
  };
}

/** Normalize every sculpt of a monument from its sculpts.yaml, write report. */
export async function normalizeMonumentSculpts(
  monument: string,
  manifestPath: string = sculptsYamlPath(monument),
): Promise<SculptReport> {
  const manifest = loadSculptsManifest(manifestPath);
  const outputDir = sculptsOutDir(monument);
  mkdirSync(outputDir, { recursive: true });
  const limits = limitsFromManifest(manifest);
  const sculpts: SculptReportEntry[] = [];
  for (const entry of manifest.sculpts) {
    const inputFile = resolveSculptInput(monument, entry.sourceFile);
    const doc = await readSculptGlb(new Uint8Array(readFileSync(inputFile)));
    const outputFile = path.join(outputDir, `${entry.id}.glb`);
    const options: NormalizeSculptOptions = {
      sourceFile: path.relative(PROJECT_ROOT, inputFile),
      outputFile: path.relative(PROJECT_ROOT, outputFile),
    };
    const result = await normalizeSculptEntry(doc, entry, options, limits);
    writeFileSync(outputFile, result.bytes);
    sculpts.push(result.report);
    const report = result.report;
    console.log(
      `${entry.id}: ${report.bytes} bytes, ${report.tris} tris, ` +
        `${report.verts} verts, ${report.nodes} nodes`,
    );
  }
  const report: SculptReport = {
    monument,
    maxOutputBytes: manifest.maxOutputBytes,
    sculpts,
  };
  const reportFile = sculptReportPath(monument);
  mkdirSync(path.dirname(reportFile), { recursive: true });
  writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

async function main(): Promise<void> {
  const monument = parseMonumentArg();
  const report = await normalizeMonumentSculpts(monument);
  console.log(
    `normalized ${report.sculpts.length} sculpts for ${monument}; ` +
      `report at ${path.relative(PROJECT_ROOT, sculptReportPath(monument))}`,
  );
}

if (isMainModule(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
