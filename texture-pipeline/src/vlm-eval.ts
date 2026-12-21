import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  isMainModule,
  materialsYamlPath,
  outMonumentDir,
  parseMonumentArg,
  PROJECT_ROOT,
  refCropsDir,
} from "./paths";
import { loadMaterialsManifest, type MaterialSpec } from "./schema";

/** Fireworks Nexus OpenAI-compatible endpoint and router model. */
export const VLM_ENDPOINT = "https://api.fireworks.ai/inference/v1";
export const VLM_MODEL = "auto";
export const VLM_TIMEOUT_MS = 180_000;

export type RubricCriterion = { id: string; name: string; description: string };

/** Six material axes graded against the real photo crops (v1.2 spec §3). */
export const RUBRIC_CRITERIA: RubricCriterion[] = [
  {
    id: "color_fidelity",
    name: "Màu sắc trung thực",
    description: "Material colour matches the real Chua Mot Cot reference crop; no invented or painted hue.",
  },
  {
    id: "no_crushed_shadows",
    name: "Không bóng chết",
    description: "No baked black shadows or blown highlights; albedo reads as diffuse surface colour.",
  },
  {
    id: "scale_and_grain",
    name: "Đúng tỉ lệ hạt/ngói",
    description: "Grain, tile rows and brick courses read at the real-world tile size, not giant or tiny.",
  },
  {
    id: "physical_roughness",
    name: "Độ lì vật lý",
    description: "Surface is matte like aged wood, lime, stone or brick; glazed green shows only a soft ceramic sheen.",
  },
  {
    id: "no_visible_tiling",
    name: "Không lộ đường lặp",
    description: "No visible repeating grid, seam line or duplicated stain across the render.",
  },
  {
    id: "paper_backdrop_harmony",
    name: "Hòa hợp nền giấy dó",
    description: "Material sits naturally against the warm do-paper backdrop under the studio lighting.",
  },
];

export function buildMaterialRubricPrompt(materialId: string): string {
  const criteria = RUBRIC_CRITERIA.map(
    (criterion) => `- ${criterion.id} (${criterion.name}): ${criterion.description}`,
  ).join("\n");
  return [
    `You are grading the heritage PBR material "${materialId}" rendered on the Chua Mot Cot 3D model against the real reference photo crop.`,
    "Images are provided in pairs: first the real reference crop, then the 3D render of the same material.",
    "Score each criterion 0-10, where 10 matches the real material closely.",
    "Criteria:",
    criteria,
    'Respond with ONLY a JSON object, no markdown fences, matching: {"overall": <0-10>, "criteria": [{"id": "<criterion id>", "score": <0-10>, "rationale": "<short reason>"}], "summary": "<short verdict>"}',
    "Include every criterion id exactly once.",
  ].join("\n");
}

const CriterionResultSchema = z.object({
  id: z.string(),
  score: z.coerce.number().min(0).max(10),
  rationale: z.string().default(""),
});

export const VlmRubricResultSchema = z.object({
  overall: z.coerce.number().min(0).max(10),
  criteria: z.array(CriterionResultSchema),
  summary: z.string().default(""),
});

export type VlmRubricResult = z.infer<typeof VlmRubricResultSchema>;

export type VlmImageInput = {
  role: string;
  label: string;
  path: string;
  bytes: number;
  dataUrl: string;
};

export type VlmRequestBody = {
  model: string;
  temperature: number;
  max_tokens: number;
  messages: {
    role: "user";
    content: (
      | { type: "text"; text: string }
      | { type: "image_url"; image_url: { url: string } }
    )[];
  }[];
};

export type VlmEvalReport = {
  monument: string;
  materialId: string;
  endpoint: string;
  model: string;
  generatedAt: string;
  images: { role: string; path: string; bytes: number }[];
  rubric: { criteria: RubricCriterion[] };
  latencyMs: number;
  usage: {
    promptTokens: number | null;
    completionTokens: number | null;
    totalTokens: number | null;
  };
  result: VlmRubricResult | null;
  parseError: string | null;
  raw: string | null;
  ok: boolean;
};

export function imageMimeType(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".webp") return "image/webp";
  if (extension === ".png") return "image/png";
  throw new Error(`Unsupported image type for ${filePath}; use .png, .jpg or .webp`);
}

function loadImage(role: string, label: string, filePath: string): VlmImageInput {
  if (!existsSync(filePath)) {
    throw new Error(`Missing VLM eval input ${filePath}`);
  }
  const bytes = readFileSync(filePath);
  return {
    role,
    label,
    path: filePath,
    bytes: bytes.length,
    dataUrl: `data:${imageMimeType(filePath)};base64,${bytes.toString("base64")}`,
  };
}

export function buildVlmRequestBody(
  materialId: string,
  images: VlmImageInput[],
): VlmRequestBody {
  const content: VlmRequestBody["messages"][number]["content"] = [
    { type: "text", text: buildMaterialRubricPrompt(materialId) },
  ];
  for (const image of images) {
    content.push({ type: "text", text: image.label });
    content.push({ type: "image_url", image_url: { url: image.dataUrl } });
  }
  return {
    model: VLM_MODEL,
    temperature: 0.2,
    max_tokens: 1500,
    messages: [{ role: "user", content }],
  };
}

export function parseRubricResult(content: string): {
  result: VlmRubricResult | null;
  parseError: string | null;
} {
  const unfenced = content.trim().replace(/^```(?:json)?\s*/i, "");
  const stripped = unfenced.endsWith("```") ? unfenced.slice(0, -3).trimEnd() : unfenced;
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start === -1 || end < start) {
    return { result: null, parseError: "No JSON object found in response" };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(stripped.slice(start, end + 1));
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    return { result: null, parseError: `Invalid JSON: ${reason}` };
  }
  const parsed = VlmRubricResultSchema.safeParse(decoded);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    return { result: null, parseError: `Schema mismatch: ${issues}` };
  }
  return { result: parsed.data, parseError: null };
}

type ChatCompletionResponse = {
  choices?: { message?: { content?: string | { type?: string; text?: string }[] } }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
};

function extractContent(payload: ChatCompletionResponse): string | null {
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("");
    return text.length > 0 ? text : null;
  }
  return null;
}

export type VlmEvalOptions = {
  monument: string;
  materialId: string;
  renderPaths: string[];
  apiKey?: string;
  reportPath?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
};

/**
 * Send a reference crop and render images of one material to Fireworks Nexus
 * and grade the six-axis material rubric. On-demand only; requires
 * NEXUS_API_KEY and is never run in CI.
 */
export async function runVlmEval(options: VlmEvalOptions): Promise<VlmEvalReport> {
  const apiKey = (options.apiKey ?? process.env.NEXUS_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error(
      'NEXUS_API_KEY is not set; "make vlm-eval" is on-demand only and is not run in CI. ' +
        "Export NEXUS_API_KEY and retry.",
    );
  }
  const manifest = loadMaterialsManifest(materialsYamlPath(options.monument));
  const spec = manifest.materials.find(
    (material: MaterialSpec) => material.id === options.materialId,
  );
  if (spec === undefined) {
    throw new Error(`Unknown material id "${options.materialId}"`);
  }
  if (options.renderPaths.length === 0) {
    throw new Error("Provide at least one --render <image> path for vlm-eval");
  }
  const images: VlmImageInput[] = [];
  if (spec.source.refCrop !== undefined) {
    const refPath = path.join(refCropsDir(options.monument), spec.source.refCrop);
    if (existsSync(refPath)) {
      images.push(loadImage("ref-crop", "Image: real reference crop.", refPath));
    }
  }
  options.renderPaths.forEach((renderPath, index) => {
    images.push(
      loadImage(
        `render-${index + 1}`,
        `Image: 3D render of ${options.materialId} (view ${index + 1}).`,
        path.resolve(renderPath),
      ),
    );
  });
  const body = buildVlmRequestBody(options.materialId, images);
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now;
  const started = now();
  const response = await fetchFn(`${VLM_ENDPOINT}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(options.timeoutMs ?? VLM_TIMEOUT_MS),
  });
  const latencyMs = Math.round(now() - started);
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error(
      `Fireworks Nexus request failed (HTTP ${response.status}): ${detail || "no body"}`,
    );
  }
  const payload = (await response.json()) as ChatCompletionResponse;
  const raw = extractContent(payload);
  const { result, parseError } =
    raw === null
      ? { result: null, parseError: "Response had no message content" }
      : parseRubricResult(raw);
  const report: VlmEvalReport = {
    monument: options.monument,
    materialId: options.materialId,
    endpoint: VLM_ENDPOINT,
    model: VLM_MODEL,
    generatedAt: new Date(now()).toISOString(),
    images: images.map((image) => ({
      role: image.role,
      path: path.relative(PROJECT_ROOT, image.path).split(path.sep).join("/"),
      bytes: image.bytes,
    })),
    rubric: { criteria: RUBRIC_CRITERIA },
    latencyMs,
    usage: {
      promptTokens: payload.usage?.prompt_tokens ?? null,
      completionTokens: payload.usage?.completion_tokens ?? null,
      totalTokens: payload.usage?.total_tokens ?? null,
    },
    result,
    parseError,
    raw,
    ok: result !== null && result.criteria.length > 0,
  };
  const reportPath =
    options.reportPath ??
    path.join(outMonumentDir(options.monument), `vlm-eval-${options.materialId}.json`);
  mkdirSync(path.dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

type CliArgs = { monument: string; materialId: string; renders: string[] };

function parseCli(argv: string[]): CliArgs {
  const monumentArgs: string[] = [];
  let materialId = "lime_plaster";
  const renders: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--monument" || arg?.startsWith("--monument=")) {
      const value = arg === "--monument" ? argv[index + 1] : arg.slice("--monument=".length);
      if (!value) throw new Error("--monument requires a value");
      monumentArgs.push("--monument", value);
      if (arg === "--monument") index += 1;
    } else if (arg === "--material") {
      const value = argv[index + 1];
      if (!value) throw new Error("--material requires a value");
      materialId = value;
      index += 1;
    } else if (arg === "--render") {
      const value = argv[index + 1];
      if (!value) throw new Error("--render requires a path");
      renders.push(value);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { monument: parseMonumentArg(monumentArgs), materialId, renders };
}

async function main(): Promise<void> {
  const args = parseCli(process.argv.slice(2));
  const report = await runVlmEval({
    monument: args.monument,
    materialId: args.materialId,
    renderPaths: args.renders,
  });
  console.log(
    `vlm-eval ${report.ok ? "ok" : "incomplete"}: ${report.latencyMs} ms; ` +
      `overall=${report.result?.overall ?? "n/a"}; material=${report.materialId}`,
  );
  if (!report.ok) {
    throw new Error(
      `vlm-eval response had no usable rubric (${report.parseError ?? "empty"}); raw text kept in the report`,
    );
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
