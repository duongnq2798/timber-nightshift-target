#!/usr/bin/env node
/**
 * Pre-bake every texture the scene loads into public/textures/*.webp.
 *
 * Two kinds of output:
 *   1. Original procedural maps (terracotta tile, brick, glazed screen,
 *      lacquer, gold leaf, painted red, water ripple, moss mask), generated
 *      here so the browser never runs 512 px fbm noise on the main thread.
 *   2. CC0 source maps (Poly Haven rough_wood + worn_mossy_plasterwall,
 *      ambientCG Rock032) converted from the downloaded 1K JPGs to WebP and
 *      resized per material-spec.json. Roughness maps are remapped into the
 *      spec's roughness range so material.roughness stays 1.0.
 *
 * Usage:
 *   node scripts/bake-textures.mjs [--sources <dir>] [--skip-cc0]
 *                                   [--out <dir>] [--seed-offset <n>]
 *
 * `--sources` points at a directory holding the downloaded CC0 JPGs (looked up
 * by basename, recursively). Only image magic bytes are accepted; nothing from
 * the source directory is executed. Without `--sources` the CC0 outputs are
 * skipped and only the procedural maps are regenerated.
 */
import { readFile, readdir, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? null : (process.argv[index + 1] ?? null);
}

const outArg = argValue("--out");
const outDir = outArg
  ? path.resolve(outArg)
  : path.join(root, "public", "textures");
const sourceDir = argValue("--sources");
const skipCc0 = process.argv.includes("--skip-cc0") || sourceDir === null;
/** Test hook: shifts every noise seed so seed-sensitivity can be verified. */
const SEED_OFFSET = Math.trunc(Number(argValue("--seed-offset") ?? 0));

// ---------------------------------------------------------------------------
// Deterministic noise (same family as the old runtime generators)
// ---------------------------------------------------------------------------

function hash2(ix, iy, seed) {
  let h = Math.trunc(seed + SEED_OFFSET);
  h = Math.imul(h ^ ix, 0x27d4eb2d);
  h = Math.imul(h ^ iy, 0x165667b1);
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  return (h >>> 0) / 4294967295;
}

const smoothstep = (t) => t * t * (3 - 2 * t);
const mix = (a, b, t) => a + (b - a) * t;
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const byte = (v) => Math.max(0, Math.min(255, Math.round(v)));

function valueNoise(size, cells, seed) {
  const out = new Float32Array(size * size);
  const step = size / cells;
  for (let y = 0; y < size; y += 1) {
    const fy = y / step;
    const y0 = Math.floor(fy) % cells;
    const y1 = (y0 + 1) % cells;
    const ty = smoothstep(fy - Math.floor(fy));
    for (let x = 0; x < size; x += 1) {
      const fx = x / step;
      const x0 = Math.floor(fx) % cells;
      const x1 = (x0 + 1) % cells;
      const tx = smoothstep(fx - Math.floor(fx));
      const top = mix(hash2(x0, y0, seed), hash2(x1, y0, seed), tx);
      const bottom = mix(hash2(x0, y1, seed), hash2(x1, y1, seed), tx);
      out[y * size + x] = mix(top, bottom, ty);
    }
  }
  return out;
}

/** Periodic anisotropic noise: fine across X, broad along Y (long grain). */
function anisoNoise(size, cellsX, cellsY, seed) {
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y += 1) {
    const fy = (y / size) * cellsY;
    const y0 = Math.floor(fy) % cellsY;
    const y1 = (y0 + 1) % cellsY;
    const ty = smoothstep(fy - Math.floor(fy));
    for (let x = 0; x < size; x += 1) {
      const fx = (x / size) * cellsX;
      const x0 = Math.floor(fx) % cellsX;
      const x1 = (x0 + 1) % cellsX;
      const tx = smoothstep(fx - Math.floor(fx));
      const top = mix(hash2(x0, y0, seed), hash2(x1, y0, seed), tx);
      const bottom = mix(hash2(x0, y1, seed), hash2(x1, y1, seed), tx);
      out[y * size + x] = mix(top, bottom, ty);
    }
  }
  return out;
}

function fbm(size, seed) {
  const octaves = [
    { cells: 4, weight: 0.5, seed },
    { cells: 8, weight: 0.26, seed: seed + 1 },
    { cells: 16, weight: 0.15, seed: seed + 2 },
    { cells: 32, weight: 0.09, seed: seed + 3 },
  ];
  const out = new Float32Array(size * size);
  for (const octave of octaves) {
    const layer = valueNoise(size, octave.cells, octave.seed);
    for (let i = 0; i < out.length; i += 1) {
      out[i] += layer[i] * octave.weight;
    }
  }
  return out;
}

/** Convert a scalar height field to an OpenGL tangent-space normal map. */
function heightToNormalRgba(height, width, heightPx, strength) {
  const data = new Uint8Array(width * heightPx * 4);
  const at = (x, y) =>
    height[((y + heightPx) % heightPx) * width + ((x + width) % width)];
  for (let y = 0; y < heightPx; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * strength;
      const dy = (at(x, y + 1) - at(x, y - 1)) * strength;
      const length = Math.hypot(dx, dy, 1);
      const offset = (y * width + x) * 4;
      data[offset] = byte(((-dx / length) * 0.5 + 0.5) * 255);
      data[offset + 1] = byte(((-dy / length) * 0.5 + 0.5) * 255);
      data[offset + 2] = byte(((1 / length) * 0.5 + 0.5) * 255);
      data[offset + 3] = 255;
    }
  }
  return data;
}

function grayRgba(size, fn) {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const value = fn(x, y, y * size + x);
      const offset = (y * size + x) * 4;
      data[offset] = byte(value);
      data[offset + 1] = byte(value);
      data[offset + 2] = byte(value);
      data[offset + 3] = 255;
    }
  }
  return data;
}

async function writeRawWebp(file, data, width, height) {
  await sharp(Buffer.from(data), {
    raw: { width, height, channels: 4 },
  })
    .webp({ quality: 82, effort: 6 })
    .toFile(path.join(outDir, file));
}

async function writeRgbWebp(file, data, width, height, quality = 82) {
  await sharp(Buffer.from(data), {
    raw: { width, height, channels: 3 },
  })
    .webp({ quality, effort: 6 })
    .toFile(path.join(outDir, file));
}

function srgbToLinear(value) {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(linear) {
  const c = Math.max(0, Math.min(1, linear));
  return Math.round(
    (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055) * 255,
  );
}

/** Read a verified source image as RGB bytes at `size` px. */
async function readSourceRgb(sources, sourceName, size) {
  const file = sources.get(sourceName.toLowerCase());
  if (file === undefined) {
    throw new Error(`Missing CC0 source: ${sourceName}`);
  }
  const buffer = await readFile(file);
  if (!magicOk(buffer)) {
    throw new Error(`Refusing non-image source: ${sourceName}`);
  }
  const { data, info } = await sharp(buffer)
    .resize(size, size, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

// ---------------------------------------------------------------------------
// Procedural maps
// ---------------------------------------------------------------------------

async function bakeProcedural() {
  const S = 512;

  // terracotta — weathered old ngói mũi hài clay field: pale warm fired-clay
  // field with broad brown-grey dust patches, dark brown-grey run-off streaks
  // along V (up the slope) and subtle olive-brown weathering near the tile
  // ends. The map is authored so that the eased tint #8C7470 multiplies it to
  // weathered reddish-brown terracotta with brown-grey weathering.
  {
    const mottle = fbm(S, 401);
    const grain = valueNoise(S, 48, 407);
    const dustField = fbm(S, 411);
    const colNoise = valueNoise(S, 18, 431);
    const streakVary = valueNoise(S, 6, 433);
    const mossField = fbm(S, 443);
    const dustColor = [182, 172, 166]; // brown-grey dust under the tint
    const streakColor = [96, 82, 70];
    const mossColor = [116, 118, 94];
    const rgba = new Uint8Array(S * S * 4);
    let dustPixels = 0;
    for (let y = 0; y < S; y += 1) {
      for (let x = 0; x < S; x += 1) {
        const i = y * S + x;
        const u = x / S;
        const v = y / S;
        const edge = Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v)) * 2;
        const edgeDarken = Math.pow(Math.max(0, 1 - edge / 0.18), 2);

        let r = 224 + (mottle[i] - 0.5) * 14 + (grain[i] - 0.5) * 6;
        let g = 215 + (mottle[i] - 0.5) * 12 + (grain[i] - 0.5) * 5;
        let b = 206 + (mottle[i] - 0.5) * 10 + (grain[i] - 0.5) * 4;

        const dust = smoothstep(clamp01((dustField[i] - 0.48) / 0.1));
        if (dust > 0.5) dustPixels += 1;
        const dustShade = 0.94 + mottle[i] * 0.06;
        r = mix(r, dustColor[0] * dustShade, dust * 0.95);
        g = mix(g, dustColor[1] * dustShade, dust * 0.95);
        b = mix(b, dustColor[2] * dustShade, dust * 0.95);

        // Narrow columns of dark run-off, broken up slowly along V.
        const col = smoothstep(clamp01((colNoise[x] - 0.5) / 0.18));
        const streak = col * (0.5 + 0.5 * streakVary[i]);
        r = mix(r, streakColor[0], streak * 0.6);
        g = mix(g, streakColor[1], streak * 0.6);
        b = mix(b, streakColor[2], streak * 0.6);

        const endBand = Math.min(v, 1 - v) < 0.12 ? 1 : 0;
        const moss = smoothstep(clamp01((mossField[i] - 0.56) / 0.12)) * (0.35 + 0.65 * endBand);
        r = mix(r, mossColor[0], moss * 0.35);
        g = mix(g, mossColor[1], moss * 0.35);
        b = mix(b, mossColor[2], moss * 0.35);

        const edgeFactor = 1 - edgeDarken * 0.22;
        const offset = i * 4;
        rgba[offset] = byte(r * edgeFactor);
        rgba[offset + 1] = byte(g * edgeFactor);
        rgba[offset + 2] = byte(b * edgeFactor);
        rgba[offset + 3] = 255;
      }
    }
    console.log(
      `tile_albedo dust coverage: ${((dustPixels / (S * S)) * 100).toFixed(1)}%`,
    );
    await writeRawWebp("tile_albedo.webp", rgba, S, S);
  }

  // terracotta — single-tile clay relief (pores, kiln warp, chipped edges).
  {
    const warp = fbm(S, 419);
    const pores = valueNoise(S, 96, 421);
    const height = new Float32Array(S * S);
    for (let y = 0; y < S; y += 1) {
      for (let x = 0; x < S; x += 1) {
        const i = y * S + x;
        const u = x / S;
        const v = y / S;
        const edge = Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v)) * 2;
        const chip = edge < 0.06 ? 0.16 * hash2(Math.floor(x / 6), Math.floor(y / 6), 431) : 0;
        const dome = Math.sin(Math.PI * clamp01(u)) * Math.sin(Math.PI * clamp01(v)) * 0.1;
        height[i] =
          0.5 + dome + (warp[i] - 0.5) * 0.3 + (pores[i] - 0.5) * 0.22 - chip;
      }
    }
    await writeRawWebp(
      "tile_normal.webp",
      heightToNormalRgba(height, S, S, 4),
      S,
      S,
    );
  }

  // terracotta — roughness 0.80 in weathered patches to 0.94 on clean clay.
  {
    const patch = fbm(S, 433);
    const data = grayRgba(S, (x, y, i) => {
      const weathered = smoothstep(clamp01((patch[i] - 0.42) / 0.3));
      const rough = 0.94 - weathered * 0.14;
      return rough * 255;
    });
    await writeRawWebp("tile_rough.webp", data, S, S);
  }

  // brick — brightness-only stretcher-bond field, worn edges, pale mortar.
  const brickHeight = new Float32Array(S * S);
  {
    const brickH = S / 8;
    const brickW = S / 4;
    const mortar = 3;
    const grain = valueNoise(S, 64, 307);
    const data = grayRgba(S, (x, y, i) => {
      const row = Math.floor(y / brickH);
      const rowOffset = (row % 2) * (brickW / 2);
      const shifted = (x + rowOffset) % S;
      const column = Math.floor(shifted / brickW);
      const yWithin = y % brickH;
      const xWithin = shifted % brickW;
      const isMortar = yWithin < mortar || xWithin < mortar;
      const edge = Math.min(yWithin, brickH - yWithin, xWithin, brickW - xWithin);
      const worn = edge < 6 ? 0.92 : 1;
      const shade =
        196 + hash2(column, row, 307) * 26 + (grain[i] - 0.5) * 12;
      const value = isMortar ? 238 + (grain[i] - 0.5) * 8 : shade * worn;
      brickHeight[i] = isMortar ? 0.28 : 0.72 * worn;
      return value;
    });
    await writeRawWebp("brick_albedo.webp", data, S, S);
    await writeRawWebp(
      "brick_normal.webp",
      heightToNormalRgba(brickHeight, S, S, 4),
      S,
      S,
    );
    const roughData = grayRgba(S, (x, y, i) => {
      const yWithin = y % (S / 8);
      const rowOffset = (Math.floor(y / (S / 8)) % 2) * (S / 8);
      const shifted = (x + rowOffset) % S;
      const xWithin = shifted % (S / 4);
      const isMortar = yWithin < 3 || xWithin < 3;
      const rough = isMortar ? 0.94 : 0.84 + (brickHeight[i] - 0.72) * 0.4;
      return Math.max(0.84, Math.min(0.94, rough)) * 255;
    });
    await writeRawWebp("brick_rough.webp", roughData, S, S);
  }

  // glazed green screen — near-white brightness map (baseColor is the albedo),
  // darker pooled edges and sparse yellow-ochre flecks.
  {
    const mottle = fbm(S, 503);
    const grain = valueNoise(S, 64, 509);
    const fleck = valueNoise(S, 24, 521);
    const data = new Uint8Array(S * S * 4);
    for (let y = 0; y < S; y += 1) {
      for (let x = 0; x < S; x += 1) {
        const i = y * S + x;
        const u = x / S;
        const v = y / S;
        const edge = Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v)) * 2;
        const pool = Math.pow(Math.max(0, 1 - edge / 0.14), 2);
        let value = 242 + (mottle[i] - 0.5) * 18 + (grain[i] - 0.5) * 10;
        value -= pool * 52;
        const offset = i * 4;
        const ochre = smoothstep(clamp01((fleck[i] - 0.66) / 0.12));
        data[offset] = byte(Math.min(255, value * (1 + ochre * 0.05)));
        data[offset + 1] = byte(value * (1 - ochre * 0.12));
        data[offset + 2] = byte(value * (1 - ochre * 0.46));
        data[offset + 3] = 255;
      }
    }
    await writeRawWebp("glazed_albedo.webp", data, S, S);
  }

  // glazed green screen — quatrefoil/floral grille relief.
  {
    const cells = 4;
    const height = new Float32Array(S * S);
    for (let y = 0; y < S; y += 1) {
      for (let x = 0; x < S; x += 1) {
        const u = (x / S) * cells;
        const v = (y / S) * cells;
        const cu = u - Math.floor(u) - 0.5;
        const cv = v - Math.floor(v) - 0.5;
        // Four lobes around the cell centre form a quatrefoil ridge.
        let ridge = 0;
        for (const [ox, oy] of [
          [0.22, 0],
          [-0.22, 0],
          [0, 0.22],
          [0, -0.22],
        ]) {
          const d = Math.hypot(cu - ox, cv - oy);
          ridge = Math.max(ridge, Math.max(0, 1 - Math.abs(d - 0.2) / 0.07));
        }
        const centre = Math.max(0, 1 - Math.hypot(cu, cv) / 0.09);
        height[y * S + x] = 0.35 + ridge * 0.5 + centre * 0.15;
      }
    }
    await writeRawWebp(
      "glazed_normal.webp",
      heightToNormalRgba(height, S, S, 5),
      S,
      S,
    );
    const patch = fbm(S, 541);
    const worn = grayRgba(S, (x, y, i) => {
      const t = smoothstep(clamp01((patch[i] - 0.45) / 0.3));
      return (0.42 + t * 0.13) * 255;
    });
    await writeRawWebp("glazed_rough.webp", worn, S, S);
  }

  // red lacquer — subtle fine grain, near-uniform (baseColor is the albedo).
  {
    const grain = valueNoise(S, 128, 601);
    const fine = valueNoise(S, 256, 607);
    const data = grayRgba(S, (x, y, i) => 238 + (grain[i] - 0.5) * 10 + (fine[i] - 0.5) * 6);
    await writeRawWebp("lacquer_albedo.webp", data, S, S);
    const height = new Float32Array(S * S);
    for (let i = 0; i < height.length; i += 1) {
      height[i] = 0.5 + (grain[i] - 0.5) * 0.5 + (fine[i] - 0.5) * 0.2;
    }
    await writeRawWebp(
      "lacquer_normal.webp",
      heightToNormalRgba(height, S, S, 2),
      S,
      S,
    );
    const patch = fbm(S, 613);
    const rough = grayRgba(S, (x, y, i) => {
      const value = 0.42 + (patch[i] - 0.5) * 0.16 + (grain[i] - 0.5) * 0.04;
      return clamp01((value - 0.38) / 0.14) * 0.14 * 255 + 0.38 * 255;
    });
    await writeRawWebp("lacquer_rough.webp", rough, S, S);
  }

  // gold leaf — faint lap texture and burnished-to-worn roughness 0.30–0.42.
  {
    const lap = valueNoise(S, 32, 701);
    const grain = valueNoise(S, 128, 709);
    const height = new Float32Array(S * S);
    for (let y = 0; y < S; y += 1) {
      for (let x = 0; x < S; x += 1) {
        const i = y * S + x;
        const bands = Math.sin((y / S) * Math.PI * 24) * 0.06;
        height[i] = 0.5 + bands + (lap[i] - 0.5) * 0.18 + (grain[i] - 0.5) * 0.06;
      }
    }
    await writeRawWebp(
      "gold_normal.webp",
      heightToNormalRgba(height, S, S, 1.5),
      S,
      S,
    );
    const patch = fbm(S, 719);
    const rough = grayRgba(S, (x, y, i) => {
      const worn = smoothstep(clamp01((patch[i] - 0.42) / 0.3));
      return (0.3 + worn * 0.12) * 255;
    });
    await writeRawWebp("gold_rough.webp", rough, S, S);
  }

  // painted red — brightness/desaturation variation only; baseColor is albedo.
  {
    const mottle = fbm(S, 733);
    const run = valueNoise(S, 16, 739);
    const data = grayRgba(S, (x, y, i) => {
      const streak = Math.max(0, run[i] - 0.62) / 0.38;
      return 240 + (mottle[i] - 0.5) * 18 - streak * 26;
    });
    await writeRawWebp("paintedred_albedo.webp", data, S, S);
    const patch = fbm(S, 743);
    const rough = grayRgba(S, (x, y, i) => {
      const chalky = smoothstep(clamp01((patch[i] - 0.45) / 0.3));
      return (0.72 + chalky * 0.14) * 255;
    });
    await writeRawWebp("paintedred_rough.webp", rough, S, S);
  }

  // water — gentle tileable ripple normals.
  {
    const ripple = fbm(S, 809);
    const detail = valueNoise(S, 24, 811);
    const height = new Float32Array(S * S);
    for (let y = 0; y < S; y += 1) {
      for (let x = 0; x < S; x += 1) {
        const i = y * S + x;
        const u = (x / S) * Math.PI * 2;
        const v = (y / S) * Math.PI * 2;
        height[i] =
          0.5 +
          Math.sin(u * 3 + Math.sin(v * 2) * 0.8) * 0.06 +
          Math.sin(v * 4 + Math.sin(u * 3) * 0.6) * 0.05 +
          (ripple[i] - 0.5) * 0.2 +
          (detail[i] - 0.5) * 0.06;
      }
    }
    await writeRawWebp(
      "water_normal.webp",
      heightToNormalRgba(height, S, S, 2),
      S,
      S,
    );
  }

  // moss mask — 256 px tileable mask for the pillar shader.
  {
    const M = 256;
    const blobs = fbm(M, 509);
    const detail = valueNoise(M, 32, 514);
    const data = grayRgba(M, (x, y, i) => {
      const base = clamp01((blobs[i] - 0.26) / 0.5);
      const value = Math.min(1, base * 0.88 + detail[i] * 0.12);
      return value * 255;
    });
    await writeRawWebp("moss_mask.webp", data, M, M);
  }

  // wooden maquette grain — tileable basswood/beech side grain shared by the
  // three wood tones. The albedo stays near-white so the material colour sets
  // the tone; the normal and roughness maps carry the soft long grain.
  {
    const grainField = (size, seed) => {
      const broad = fbm(size, seed);
      const streaks = anisoNoise(size, 160, 5, seed + 31);
      const fine = anisoNoise(size, 260, 10, seed + 47);
      const pores = valueNoise(size, 128, seed + 59);
      const height = new Float32Array(size * size);
      for (let i = 0; i < height.length; i += 1) {
        height[i] = clamp01(
          0.5 +
            (broad[i] - 0.5) * 0.18 +
            (streaks[i] - 0.5) * 0.58 +
            (fine[i] - 0.5) * 0.26 +
            (pores[i] - 0.5) * 0.06,
        );
      }
      return { height, streaks, fine };
    };

    const A = 1024;
    const albedoField = grainField(A, 601);
    const albedo = new Uint8Array(A * A * 4);
    for (let i = 0; i < A * A; i += 1) {
      const h = albedoField.height[i];
      const dark = smoothstep(clamp01((0.3 - albedoField.streaks[i]) / 0.12));
      const base = 243 + (h - 0.5) * 24 - dark * 14;
      const offset = i * 4;
      albedo[offset] = byte(base);
      albedo[offset + 1] = byte(base * 0.985);
      albedo[offset + 2] = byte(base * 0.95);
      albedo[offset + 3] = 255;
    }
    await writeRawWebp("wood_grain_albedo.webp", albedo, A, A);

    const N = 512;
    const normalField = grainField(N, 601);
    await writeRawWebp(
      "wood_grain_normal.webp",
      heightToNormalRgba(normalField.height, N, N, 1.8),
      N,
      N,
    );
    const rough = grayRgba(N, (x, y, i) => {
      const t = clamp01(
        0.5 +
          (normalField.height[i] - 0.5) * 0.85 +
          (normalField.fine[i] - 0.5) * 0.35,
      );
      return mix(0.62, 0.82, t) * 255;
    });
    await writeRawWebp("wood_grain_rough.webp", rough, N, N);
  }
}

// ---------------------------------------------------------------------------
// CC0 source conversion
// ---------------------------------------------------------------------------

async function collectSources(dir) {
  const found = new Map();
  async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        found.set(entry.name.toLowerCase(), full);
      }
    }
  }
  await walk(dir);
  return found;
}

function magicOk(buffer) {
  // JPEG (FF D8 FF) or PNG (89 50 4E 47 0D 0A 1A 0A)
  const jpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const png =
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47;
  return jpeg || png;
}

async function convertMap(sources, sourceName, outFile, size) {
  const file = sources.get(sourceName.toLowerCase());
  if (file === undefined) {
    throw new Error(`Missing CC0 source: ${sourceName}`);
  }
  const buffer = await readFile(file);
  if (!magicOk(buffer)) {
    throw new Error(`Refusing non-image source: ${sourceName}`);
  }
  await sharp(buffer)
    .resize(size, size, { fit: "fill" })
    .removeAlpha()
    .webp({ quality: 80, effort: 6 })
    .toFile(path.join(outDir, outFile));
}

async function convertRoughness(sources, sourceName, outFile, size, range) {
  const file = sources.get(sourceName.toLowerCase());
  if (file === undefined) {
    throw new Error(`Missing CC0 source: ${sourceName}`);
  }
  const buffer = await readFile(file);
  if (!magicOk(buffer)) {
    throw new Error(`Refusing non-image source: ${sourceName}`);
  }
  const { data, info } = await sharp(buffer)
    .resize(size, size, { fit: "fill" })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let min = 255;
  let max = 0;
  for (const value of data) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const span = Math.max(1, max - min);
  const [lo, hi] = range;
  const rgb = Buffer.alloc(info.width * info.height * 3);
  for (let i = 0; i < data.length; i += 1) {
    const t = (data[i] - min) / span;
    const value = Math.round((lo + t * (hi - lo)) * 255);
    rgb[i * 3] = value;
    rgb[i * 3 + 1] = value;
    rgb[i * 3 + 2] = value;
  }
  await sharp(rgb, {
    raw: { width: info.width, height: info.height, channels: 3 },
  })
    .webp({ quality: 82, effort: 6 })
    .toFile(path.join(outDir, outFile));
}

/** Lift a colour map with per-channel linear gain in linear RGB. */
async function convertLinearGain(
  sources,
  sourceName,
  outFile,
  size,
  gains,
) {
  const { data } = await readSourceRgb(sources, sourceName, size);
  for (let i = 0; i < data.length; i += 3) {
    for (let c = 0; c < 3; c += 1) {
      data[i + c] = linearToSrgb(srgbToLinear(data[i + c]) * gains[c]);
    }
  }
  await writeRgbWebp(outFile, data, size, size, 82);
}

/**
 * Lift a colour map to a target sRGB mean with a levels contrast around it,
 * keeping the map's texture detail (used for the pale limestone pillar).
 */
async function convertLevels(
  sources,
  sourceName,
  outFile,
  size,
  targetMean,
  contrast,
) {
  const { data } = await readSourceRgb(sources, sourceName, size);
  const pixels = size * size;
  const sourceMean = [0, 0, 0];
  for (let i = 0; i < pixels; i += 1) {
    for (let c = 0; c < 3; c += 1) {
      sourceMean[c] += data[i * 3 + c];
    }
  }
  for (let c = 0; c < 3; c += 1) sourceMean[c] /= pixels;
  const offset = targetMean.map((t, c) => t - contrast * sourceMean[c]);
  const out = new Uint8Array(data.length);
  for (let pass = 0; pass < 3; pass += 1) {
    const mean = [0, 0, 0];
    for (let i = 0; i < pixels; i += 1) {
      for (let c = 0; c < 3; c += 1) {
        const value = byte(offset[c] + contrast * data[i * 3 + c]);
        out[i * 3 + c] = value;
        mean[c] += value;
      }
    }
    for (let c = 0; c < 3; c += 1) {
      mean[c] /= pixels;
      offset[c] += targetMean[c] - mean[c];
    }
  }
  await writeRgbWebp(outFile, out, size, size, 82);
}

/**
 * Re-bake the lime plaster: desaturate the mossy source by ~50%, lift it to a
 * grey-white plaster mean (#DCDBD7) and overlay a deterministic vertical
 * rain-streak / mould layer covering roughly 10–20% of the surface.
 */
async function bakePlasterAlbedo(sources) {
  const S = 512;
  const targetMean = [220, 219, 215]; // #DCDBD7
  const contrast = 0.8;
  const { data } = await readSourceRgb(
    sources,
    "worn_mossy_plasterwall_diff_1k.jpg",
    S,
  );
  const pixels = S * S;
  const desat = new Float32Array(pixels * 3);
  const sourceMean = [0, 0, 0];
  for (let i = 0; i < pixels; i += 1) {
    const r = data[i * 3];
    const g = data[i * 3 + 1];
    const b = data[i * 3 + 2];
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    for (let c = 0; c < 3; c += 1) {
      const value = 0.5 * data[i * 3 + c] + 0.5 * luma;
      desat[i * 3 + c] = value;
      sourceMean[c] += value;
    }
  }
  for (let c = 0; c < 3; c += 1) sourceMean[c] /= pixels;

  // Vertical rain streaks: narrow columns modulated slowly down V, plus a
  // wider faint wash so the streaks read as run-off rather than stripes.
  const colNoise = valueNoise(S, 18, 911);
  const fineNoise = valueNoise(S, 42, 917);
  const streakVary = valueNoise(S, 5, 919);
  const factor = new Float32Array(pixels);
  let covered = 0;
  let meanFactor = 0;
  for (let y = 0; y < S; y += 1) {
    for (let x = 0; x < S; x += 1) {
      const i = y * S + x;
      const col = smoothstep(clamp01((colNoise[x] - 0.74) / 0.1));
      const fine = smoothstep(clamp01((fineNoise[x] - 0.8) / 0.08));
      const vary = 0.55 + 0.45 * streakVary[i];
      const streak = clamp01(col * vary + fine * vary * 0.25);
      const mask = streak * 0.55;
      factor[i] = 1 - mask;
      if (mask > 0.1) covered += 1;
      meanFactor += factor[i];
    }
  }
  meanFactor /= pixels;

  const baseMean = targetMean.map((t) => t / meanFactor);
  const offset = baseMean.map((t, c) => t - contrast * sourceMean[c]);
  const out = new Uint8Array(pixels * 3);
  for (let pass = 0; pass < 3; pass += 1) {
    const mean = [0, 0, 0];
    for (let i = 0; i < pixels; i += 1) {
      const f = factor[i];
      for (let c = 0; c < 3; c += 1) {
        const base = byte(offset[c] + contrast * desat[i * 3 + c]);
        const value = byte(base * f);
        out[i * 3 + c] = value;
        mean[c] += value;
      }
    }
    for (let c = 0; c < 3; c += 1) {
      mean[c] /= pixels;
      offset[c] += (targetMean[c] - mean[c]) / meanFactor;
    }
  }
  console.log(
    `plaster_albedo streak coverage: ${((covered / pixels) * 100).toFixed(1)}%`,
  );
  await writeRgbWebp("plaster_albedo.webp", out, S, S, 82);
}

async function bakeCc0() {
  const sources = await collectSources(sourceDir);

  // Poly Haven rough_wood — limWood + soffit. The source is mid-dark; a
  // linear gain of ~1.9 lifts the map mean to #8F867C so tint #9A8B7E lands
  // on the approved effective albedo #54463A and the grain stays legible.
  await convertLinearGain(
    sources,
    "rough_wood_diff_1k.jpg",
    "limwood_albedo.webp",
    1024,
    [1.81, 1.87, 2.03],
  );
  await convertMap(sources, "rough_wood_nor_gl_1k.jpg", "limwood_normal.webp", 1024);
  await convertRoughness(
    sources,
    "rough_wood_rough_1k.jpg",
    "limwood_rough.webp",
    512,
    [0.68, 0.88],
  );
  await convertMap(sources, "rough_wood_arm_1k.jpg", "limwood_arm.webp", 512);

  // ambientCG Rock032 — stone. Lifted to map mean #D4D2CD so tint #F2EDE0
  // lands on the pale limestone target #C9C3B4, clearly lighter than limWood.
  await convertLevels(
    sources,
    "Rock032_1K-JPG_Color.jpg",
    "stone_albedo.webp",
    512,
    [212, 210, 205],
    1.4,
  );
  await convertMap(sources, "Rock032_1K-JPG_NormalGL.jpg", "stone_normal.webp", 512);
  await convertRoughness(
    sources,
    "Rock032_1K-JPG_Roughness.jpg",
    "stone_rough.webp",
    512,
    [0.82, 0.94],
  );
  await convertMap(
    sources,
    "Rock032_1K-JPG_AmbientOcclusion.jpg",
    "stone_ao.webp",
    512,
  );

  // Poly Haven worn_mossy_plasterwall — plasteredBrick.
  await bakePlasterAlbedo(sources);
  await convertMap(
    sources,
    "worn_mossy_plasterwall_nor_gl_1k.jpg",
    "plaster_normal.webp",
    512,
  );
  await convertRoughness(
    sources,
    "worn_mossy_plasterwall_rough_1k.jpg",
    "plaster_rough.webp",
    512,
    [0.88, 0.96],
  );
  await convertMap(
    sources,
    "worn_mossy_plasterwall_arm_1k.jpg",
    "plaster_arm.webp",
    512,
  );
}

// ---------------------------------------------------------------------------

async function main() {
  await mkdir(outDir, { recursive: true });
  await bakeProcedural();
  if (!skipCc0) {
    await bakeCc0();
  } else {
    console.log("Skipping CC0 maps (pass --sources <dir> to regenerate them).");
  }
  const files = (await readdir(outDir)).filter((name) => name.endsWith(".webp")).sort();
  let total = 0;
  for (const name of files) {
    const info = await stat(path.join(outDir, name));
    total += info.size;
    console.log(`${name}: ${(info.size / 1024).toFixed(1)} KB`);
  }
  console.log(`total: ${(total / 1024).toFixed(1)} KB`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

export { magicOk };
