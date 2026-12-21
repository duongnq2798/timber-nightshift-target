#!/usr/bin/env node
/**
 * Wave 2 v4.0 capture contract: five real-GPU PNGs into docs/shots/v4.0/.
 *
 *   01-atlas-home.png                  `/` heritage atlas (map + six cards)
 *   02-chua-mot-cot-front-clear.png    `/monument/chua-mot-cot` front hero view
 *   03-khue-van-cac-wooden.png         `/monument/khue-van-cac` Mộc bản
 *   04-khue-van-cac-heritage.png       `/monument/khue-van-cac` Hoàn thiện
 *   05-khue-van-cac-topdown-shadow.png `/monument/khue-van-cac` top-down shadow
 *
 * Refuses to save when WEBGL_debug_renderer_info reports a software renderer
 * (SwiftShader / llvmpipe), unless --allow-software is passed.
 */
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const allowSoftware = process.argv.includes("--allow-software");
const port = Number(process.env.SHOT_PORT ?? 3147);
const baseUrl = process.env.SHOT_BASE_URL ?? `http://localhost:${port}`;
const outDir = path.join(root, "docs", "shots", "v4.0");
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
    if (await reachable(url)) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function readRenderer(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector("canvas") ?? document.createElement("canvas");
    const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    if (gl === null) return { debugInfo: false, vendor: null, renderer: null };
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

async function waitScene(page) {
  await page.waitForSelector("canvas", { timeout: 90_000 });
  await page.waitForFunction(() => window.__timberModelsReady === true, undefined, {
    timeout: 90_000,
  });
  await page.waitForTimeout(1200);
}

/** Drag the orbit controls straight up and zoom out for a top-down view. */
async function orbitTopDown(page) {
  const box = await page.locator("canvas").boundingBox();
  if (box === null) throw new Error("No canvas for the top-down orbit");
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx, cy + 600, { steps: 24 });
  await page.mouse.up();
  await page.mouse.move(cx, cy);
  await page.mouse.wheel(0, 900);
  await page.waitForTimeout(1000);
}

async function capture(page, file, { info, fullPage = false }) {
  const { debugInfo, vendor, renderer } = await readRenderer(page);
  const rendererInfo = debugInfo
    ? `${vendor ?? "unknown"} / ${renderer ?? "unknown"}`
    : "WEBGL_debug_renderer_info unavailable";
  const softwareDetected =
    !debugInfo || renderer === null || SOFTWARE.test(`${vendor} ${renderer}`);
  if (softwareDetected && !allowSoftware) {
    throw new Error(
      `Refusing to save ${file}: cannot confirm a real GPU (${rendererInfo})`,
    );
  }
  await mkdir(outDir, { recursive: true });
  const target = path.join(outDir, file);
  await page.screenshot({
    path: target,
    fullPage,
    timeout: 120_000,
    animations: "disabled",
  });
  console.log(`saved ${path.relative(root, target)} (${rendererInfo}) ${info}`);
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
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      reducedMotion: "reduce",
    });

    const atlas = await context.newPage();
    await atlas.goto(`${baseUrl}/`, { waitUntil: "networkidle", timeout: 90_000 });
    await atlas.waitForTimeout(800);
    await capture(atlas, "01-atlas-home.png", { info: "atlas home", fullPage: true });
    await atlas.close();

    const chua = await context.newPage();
    await chua.goto(`${baseUrl}/monument/chua-mot-cot`, {
      waitUntil: "load",
      timeout: 90_000,
    });
    await waitScene(chua);
    await capture(chua, "02-chua-mot-cot-front-clear.png", {
      info: "Chùa Một Cột front hero",
    });
    await chua.close();

    const khue = await context.newPage();
    await khue.goto(`${baseUrl}/monument/khue-van-cac`, {
      waitUntil: "load",
      timeout: 90_000,
    });
    await waitScene(khue);
    await capture(khue, "03-khue-van-cac-wooden.png", {
      info: "Khuê Văn Các Mộc bản",
    });

    await khue.getByRole("radio", { name: "Hoàn thiện" }).click();
    await khue.waitForTimeout(2000);
    await capture(khue, "04-khue-van-cac-heritage.png", {
      info: "Khuê Văn Các Hoàn thiện",
    });

    await orbitTopDown(khue);
    await capture(khue, "05-khue-van-cac-topdown-shadow.png", {
      info: "Khuê Văn Các Hoàn thiện top-down shadow",
    });
    await khue.close();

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
