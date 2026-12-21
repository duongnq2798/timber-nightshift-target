/**
 * Fireworks Nexus multimodal vision client for the v4.4 VLM review stage.
 *
 * Reuses the `NEXUS_API_KEY` resolution, endpoint and Anthropic `/messages` format from
 * the Stage 0 planner. Rendered GPU views and Stage 0 reference photos are encoded as
 * base64 `image` blocks; oversized images are downscaled in memory to a 1024 px JPEG
 * with `sharp` (resolved from `texture-pipeline/package.json`) so requests stay fast
 * and token-cheap.
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ANTHROPIC_VERSION,
  NEXUS_MESSAGES_URL,
  NEXUS_MODEL,
  resolveFireworksApiKey,
} from "./research/planner.js";
import { scrubString } from "./scrub.js";
import { NOOP_TRACER, type TraceRecorder } from "./types.js";

/** Maximum width (or height) kept before an image is downscaled. */
export const VLM_MAX_IMAGE_DIMENSION = 1024;
/** Maximum file size kept before an image is downscaled. */
export const VLM_MAX_IMAGE_BYTES = 500 * 1024;
/** JPEG quality used when downscaling an oversized image. */
export const VLM_JPEG_QUALITY = 85;
/** Token cap for one vision reply; `thinking` stays disabled so JSON is never starved. */
export const VLM_MAX_TOKENS = 4096;

/** Whether an image is a rendered GPU view or a Stage 0 reference photo. */
export type VlmImageKind = "render" | "reference";

/** One image supplied to the vision model with a human-readable label. */
export interface VlmImageInput {
  label: string;
  path: string;
  kind: VlmImageKind;
}

/** A single vision evaluation request. */
export interface VlmVisionRequest {
  prompt: string;
  images: VlmImageInput[];
  maxTokens?: number;
}

/** The model's text reply plus token usage and the routed model id. */
export interface VlmVisionResponse {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

/** Vision model boundary; injected in unit tests. */
export interface VlmVisionClient {
  evaluate(request: VlmVisionRequest): Promise<VlmVisionResponse>;
}

/** Options for {@link createFireworksVlmClient}. */
export interface FireworksVlmClientOptions {
  /** Explicit API key; skips env and settings lookup. */
  apiKey?: string;
  /** Environment map read for `NEXUS_API_KEY`; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Path to `.claude/settings.local.json` used as key fallback. */
  settingsPath?: string;
  /** Endpoint override; defaults to the Fireworks Nexus `/messages` URL. */
  endpoint?: string;
  /** Fetch implementation override for unit tests. */
  fetchImpl?: typeof fetch;
  /** Trace recorder; defaults to the no-op tracer. */
  tracer?: TraceRecorder;
}

interface SharpPipeline {
  metadata(): Promise<{ width?: number; height?: number }>;
  resize(width: number, height: number, options?: Record<string, unknown>): SharpPipeline;
  jpeg(options?: Record<string, unknown>): SharpPipeline;
  toBuffer(): Promise<Buffer>;
}

type SharpFactory = (input: unknown, options?: Record<string, unknown>) => SharpPipeline;

// Resolve sharp from the texture-pipeline workspace (its only owner).
const sharpRequire = createRequire(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../texture-pipeline/package.json",
  ),
);

function loadSharpSafe(): SharpFactory | undefined {
  try {
    return sharpRequire("sharp") as SharpFactory;
  } catch {
    return undefined;
  }
}

interface EncodedImage {
  mediaType: string;
  data: string;
}

function mimeTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "image/png";
}

function pngWidth(buffer: Buffer): number | undefined {
  if (buffer.length < 24) return undefined;
  const isPng =
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47;
  return isPng ? buffer.readUInt32BE(16) : undefined;
}

async function measureImage(
  buffer: Buffer,
  sharp: SharpFactory | undefined,
): Promise<{ width?: number }> {
  if (sharp !== undefined) {
    try {
      const meta = await sharp(buffer).metadata();
      if (meta.width !== undefined) return { width: meta.width };
    } catch {
      // Fall through to the PNG header probe.
    }
  }
  const width = pngWidth(buffer);
  return width === undefined ? {} : { width };
}

async function encodeImage(
  input: VlmImageInput,
  sharp: SharpFactory | undefined,
): Promise<EncodedImage> {
  const buffer = await readFile(input.path);
  const { width } = await measureImage(buffer, sharp);
  const oversized =
    (width !== undefined && width > VLM_MAX_IMAGE_DIMENSION) ||
    buffer.length > VLM_MAX_IMAGE_BYTES;
  if (oversized && sharp !== undefined) {
    try {
      const resized = await sharp(buffer)
        .resize(VLM_MAX_IMAGE_DIMENSION, VLM_MAX_IMAGE_DIMENSION, {
          fit: "inside",
          withoutEnlargement: true,
        })
        .jpeg({ quality: VLM_JPEG_QUALITY })
        .toBuffer();
      return { mediaType: "image/jpeg", data: resized.toString("base64") };
    } catch {
      // Fall back to the raw buffer below.
    }
  }
  return { mediaType: mimeTypeFor(input.path), data: buffer.toString("base64") };
}

interface AnthropicResponseBody {
  stop_reason?: string;
  model?: string;
  content?: Array<{ type?: string; text?: string }>;
  usage?: { input_tokens?: number; output_tokens?: number };
}

function extractResponseText(body: AnthropicResponseBody): string {
  const blocks = Array.isArray(body.content) ? body.content : [];
  const text = blocks
    .filter((block) => block.type === "text" || block.type === undefined)
    .map((block) => block.text ?? "")
    .join("")
    .trim();
  if (text.length === 0) {
    const kinds = blocks.map((block) => block.type ?? "text").join(",") || "none";
    throw new Error(
      `Fireworks Nexus vision returned an empty message (stop_reason=${body.stop_reason ?? "unknown"}, ` +
        `model=${body.model ?? "unknown"}, blocks=${kinds})`,
    );
  }
  return text;
}

function buildContentBlocks(
  images: VlmImageInput[],
  encoded: EncodedImage[],
  prompt: string,
): Array<Record<string, unknown>> {
  const content: Array<Record<string, unknown>> = [];
  images.forEach((image, index) => {
    content.push({ type: "text", text: `[${image.kind}] ${image.label}` });
    const item = encoded[index] as EncodedImage;
    content.push({
      type: "image",
      source: { type: "base64", media_type: item.mediaType, data: item.data },
    });
  });
  content.push({ type: "text", text: prompt });
  return content;
}

function extractFencedBody(text: string): string | null {
  const open = text.indexOf("```");
  if (open === -1) return null;
  let start = open + 3;
  if (text.slice(start, start + 4).toLowerCase() === "json") start += 4;
  while (start < text.length && /\s/.test(text.charAt(start))) start += 1;
  const close = text.indexOf("```", start);
  if (close === -1) return null;
  return text.slice(start, close);
}

function extractJsonCandidate(rawText: string): string | null {
  const text = rawText.trim();
  if (!text) return null;
  const body = (extractFencedBody(text) ?? text).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  return body.slice(start, end + 1);
}

function jsonSyntaxError(rawText: string): string | null {
  const candidate = extractJsonCandidate(rawText);
  if (candidate === null) return "no JSON object found in the reply";
  try {
    JSON.parse(candidate);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function scrubbedError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(scrubString(message));
}

function errorSnippet(text: string): string {
  return scrubString(text).slice(0, 300);
}

/**
 * Create a `VlmVisionClient` backed by Fireworks Nexus (`auto`, Anthropic multimodal
 * `/messages` endpoint).
 *
 * Every request sends `thinking: { type: "disabled" }` and `temperature: 0`. When the
 * reply is not valid JSON syntax, one retry is sent with the parse error asking for a
 * single valid JSON object. All error text is scrubbed of credentials.
 *
 * @param options - Optional key, env, settings path, endpoint, fetch and tracer overrides.
 * @returns A client whose `evaluate()` posts labeled base64 images plus the prompt.
 */
export function createFireworksVlmClient(
  options: FireworksVlmClientOptions = {},
): VlmVisionClient {
  const apiKey = resolveFireworksApiKey(options);
  const endpoint = options.endpoint ?? NEXUS_MESSAGES_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const tracer = options.tracer ?? NOOP_TRACER;

  async function postMessages(
    messages: Array<{ role: string; content: unknown }>,
    maxTokens: number,
  ): Promise<VlmVisionResponse> {
    const body = {
      model: NEXUS_MODEL,
      max_tokens: maxTokens,
      temperature: 0,
      thinking: { type: "disabled" },
      messages,
    };
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        authorization: `Bearer ${apiKey}`,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = errorSnippet(await response.text().catch(() => ""));
      throw new Error(`Fireworks Nexus vision request failed with HTTP ${response.status}: ${detail}`);
    }
    const payload = (await response.json()) as AnthropicResponseBody;
    return {
      text: extractResponseText(payload),
      model: payload.model ?? NEXUS_MODEL,
      inputTokens: payload.usage?.input_tokens ?? 0,
      outputTokens: payload.usage?.output_tokens ?? 0,
    };
  }

  async function evaluate(request: VlmVisionRequest): Promise<VlmVisionResponse> {
    try {
      return await tracer.withToolSpan(
        "vlm.fireworks_vision",
        { model: NEXUS_MODEL, images: request.images.length },
        async () => {
          const sharp = loadSharpSafe();
          const encoded: EncodedImage[] = [];
          for (const image of request.images) {
            encoded.push(await encodeImage(image, sharp));
          }
          const content = buildContentBlocks(request.images, encoded, request.prompt);
          const maxTokens = request.maxTokens ?? VLM_MAX_TOKENS;
          const first = await postMessages([{ role: "user", content }], maxTokens);
          const syntaxError = jsonSyntaxError(first.text);
          if (syntaxError === null) {
            return { result: first, passed: true, outputText: first.text };
          }
          const retryMessages = [
            { role: "user", content },
            { role: "assistant", content: first.text },
            {
              role: "user",
              content:
                `Your previous reply was not valid JSON (${syntaxError}). ` +
                "Reply again with ONE valid JSON object only, no markdown fence and no commentary.",
            },
          ];
          const second = await postMessages(retryMessages, maxTokens);
          const secondError = jsonSyntaxError(second.text);
          if (secondError !== null) {
            throw new Error(
              `Fireworks Nexus vision returned invalid JSON after retry (${secondError}): ` +
                `${errorSnippet(second.text)}`,
            );
          }
          return { result: second, passed: true, outputText: second.text };
        },
      );
    } catch (error) {
      const scrubbed = scrubbedError(error);
      tracer.captureError(scrubbed, { operation: "vlm.fireworks_vision" });
      throw scrubbed;
    }
  }

  return { evaluate };
}
