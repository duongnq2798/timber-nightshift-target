#!/usr/bin/env node
/**
 * Deterministic MVP 0.2 capture contract.
 *
 * Usage:
 *   node scripts/capture.mjs [--allow-software] [--out <dir>] [--suite v1.4|v1.6]
 *
 * Writes five 1280x800 PNGs into docs/shots/mvp-0.2/ using the `?shot=`
 * query contract (fixed camera pose + mode/shading, waits for
 * window.__timberShotReady):
 *   01-hero-light-studio.png
 *   02-closeup-struts-pillar.png
 *   03-closeup-roof-tiles.png
 *   04-exploded-structure.png
 *   05-provenance-mode.png
 *
 * It reads WEBGL_debug_renderer_info and REFUSES to save when the renderer is
 * SwiftShader or llvmpipe, unless --allow-software is passed; in that case the
 * files are written with a `-software` suffix.
 */
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const allowSoftware = process.argv.includes("--allow-software");
const outArgIndex = process.argv.indexOf("--out");
const outArg = outArgIndex === -1 ? null : process.argv[outArgIndex + 1];
const port = Number(process.env.SHOT_PORT ?? 3000);
const baseUrl = process.env.SHOT_BASE_URL ?? `http://localhost:${port}`;
const suiteArgIndex = process.argv.indexOf("--suite");
const suite = suiteArgIndex === -1 ? "mvp-0.2" : process.argv[suiteArgIndex + 1];

const SHOT_SUITES = {
  "mvp-0.2": [
    { shot: "hero", file: "01-hero-light-studio.png" },
    { shot: "struts", file: "02-closeup-struts-pillar.png" },
    { shot: "roof", file: "03-closeup-roof-tiles.png" },
    { shot: "exploded", file: "04-exploded-structure.png" },
    { shot: "provenance", file: "05-provenance-mode.png" },
  ],
  "v1.4": [
    { shot: "lookdev", file: "01-lookdev-balls.png" },
    { shot: "heritage-hero", file: "02-heritage-hero.png" },
    { shot: "heritage-struts", file: "03-heritage-struts.png" },
    { shot: "heritage-roof", file: "04-heritage-roof.png" },
    { shot: "hero", file: "05-wooden-hero-check.png" },
  ],
  "v1.6": [
    { shot: "heritage-hero", file: "01-heritage-hero.png" },
    { shot: "heritage-roof", file: "02-heritage-roof-closeup.png" },
    { shot: "hero", file: "03-wooden-hero-check.png" },
  ],
  "v2.1": [
    { shot: "heritage-hero", file: "01-heritage-hero.png" },
    { shot: "heritage-lotus", file: "02-heritage-lotus-pond.png" },
    { shot: "heritage-shrine", file: "03-heritage-shrine-interior.png" },
    { shot: "heritage-roof", file: "04-heritage-roof-closeup.png" },
    { shot: "hero", file: "05-wooden-hero-check.png" },
  ],
};

const SHOTS = SHOT_SUITES[suite];
if (SHOTS === undefined) {
  throw new Error(`Unknown suite "${suite}" (expected ${Object.keys(SHOT_SUITES).join(" | ")})`);
}

const outDir = outArg
  ? path.resolve(outArg)
  : path.join(root, "docs", "shots", suite);

const SOFTWARE = /swiftshader|llvmpipe|software/i;

async function reachable(url) {
  try {
    const response = await fetch(url, { method: "HEAD" });
    return response.status < 500;
  } catch {
    return false;
  }
}

async function waitForServer(url, timeoutMs = 120_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await reachable(url)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function readRenderer(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector("canvas");
    if (canvas === null) {
      return { vendor: null, renderer: null };
    }
    const gl =
      canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    if (gl === null) {
      return { vendor: null, renderer: null };
    }
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    if (ext !== null) {
      return {
        debugInfo: true,
        vendor: gl.getParameter(ext.UNMASKED_VENDOR_WEBGL),
        renderer: gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
      };
    }
    return { debugInfo: false, vendor: null, renderer: null };
  });
}

function softwareSuffix(file) {
  return file.replace(/\.png$/, "-software.png");
}

async function main() {
  let server;
  if (!(await reachable(baseUrl))) {
    console.log(`Starting dev server on port ${port}...`);
    const nextBin = path.join(root, "node_modules", "next", "dist", "bin", "next");
    server = spawn(process.execPath, [nextBin, "dev", "--port", String(port)], {
      cwd: root,
      stdio: "inherit",
      detached: true,
    });
    if (!(await waitForServer(baseUrl))) {
      throw new Error(`Dev server did not answer at ${baseUrl}`);
    }
  }

  const browser = await chromium.launch({
    args: ["--ignore-gpu-blocklist", "--enable-gpu"],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 1,
      reducedMotion: "reduce",
    });

    for (const { shot, file } of SHOTS) {
      const page = await context.newPage();
      await page.goto(`${baseUrl}/?shot=${shot}`, {
        waitUntil: "load",
        timeout: 90_000,
      });
      await page.waitForSelector("canvas", { timeout: 90_000 });
      await page.waitForFunction(
        () => window.__timberShotReady === true,
        undefined,
        { timeout: 90_000 },
      );

      const { debugInfo, vendor, renderer } = await readRenderer(page);
      const info = debugInfo
        ? `${vendor ?? "unknown"} / ${renderer ?? "unknown"}`
        : "WEBGL_debug_renderer_info unavailable";
      const softwareDetected =
        !debugInfo || renderer === null || SOFTWARE.test(`${vendor} ${renderer}`);
      if (softwareDetected) {
        if (!allowSoftware) {
          throw new Error(
            `Refusing to save: cannot confirm a real GPU (${info}). ` +
              "Run on a real GPU, or pass --allow-software to write *-software.png files.",
          );
        }
        console.warn(`Software/unknown renderer (${info}); writing with -software suffix.`);
      }

      await mkdir(outDir, { recursive: true });
      const target = path.join(
        outDir,
        softwareDetected ? softwareSuffix(file) : file,
      );
      await page.screenshot({
        path: target,
        timeout: 120_000,
        animations: "disabled",
      });
      console.log(`saved ${path.relative(root, target)} (${info})`);
      await page.close();
    }

    await context.close();
  } finally {
    await browser.close();
    if (server?.pid !== undefined) {
      try {
        process.kill(-server.pid, "SIGTERM");
      } catch {
        // The server may already have exited.
      }
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
