import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import OpenAI from "openai";
import { PROJECT_ROOT } from "./paths";

/**
 * Fireworks Nexus OpenAI-compatible endpoint.
 * The Nexus Pro plan requires model "auto"; named models return HTTP 403.
 */
export const NEXUS_BASE_URL = "https://api.fireworks.ai/inference/v1";
export const NEXUS_MODEL = "auto";

export type NexusUsage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
};

export type NexusJsonResult<T> = {
  data: T;
  latencyMs: number;
  usage: NexusUsage;
  content: string;
};

export type CallNexusOptions = {
  system: string;
  user: string;
  temperature?: number;
  timeoutMs?: number;
  retries?: number;
  label?: string;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Load `.env` from the source-scraper root without overwriting existing env vars.
 * Keeps NEXUS_API_KEY out of source code and out of git.
 */
export function loadEnvFile(
  filePath: string = path.join(PROJECT_ROOT, ".env"),
): void {
  if (!existsSync(filePath)) return;
  const raw = readFileSync(filePath, "utf8");

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(trimmed);
    if (!match) continue;

    const key = match[1];
    let value = trimmed.slice(match[0].length).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function createNexusClient(): OpenAI {
  loadEnvFile();
  const apiKey = process.env.NEXUS_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    throw new Error(
      "NEXUS_API_KEY is not set. Copy .env.example to .env and add your Fireworks Nexus key.",
    );
  }
  return new OpenAI({
    apiKey,
    baseURL: NEXUS_BASE_URL,
    timeout: 60_000,
    maxRetries: 0,
  });
}

export function parseJsonContent(content: string): unknown {
  const trimmed = content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to extract the first JSON object/array from prose.
  }

  const objectStart = trimmed.indexOf("{");
  const objectEnd = trimmed.lastIndexOf("}");
  if (objectStart >= 0 && objectEnd > objectStart) {
    return JSON.parse(trimmed.slice(objectStart, objectEnd + 1));
  }

  const arrayStart = trimmed.indexOf("[");
  const arrayEnd = trimmed.lastIndexOf("]");
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    return JSON.parse(trimmed.slice(arrayStart, arrayEnd + 1));
  }

  throw new Error("Nexus response did not contain valid JSON");
}

export async function callNexusJson<T>(
  options: CallNexusOptions,
): Promise<NexusJsonResult<T>> {
  const client = createNexusClient();
  const retries = options.retries ?? 2;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const started = performance.now();
    try {
      const response = await client.chat.completions.create(
        {
          model: NEXUS_MODEL,
          messages: [
            { role: "system", content: options.system },
            { role: "user", content: options.user },
          ],
          temperature: options.temperature ?? 0,
          response_format: { type: "json_object" },
        },
        options.timeoutMs ? { timeout: options.timeoutMs } : undefined,
      );

      const latencyMs = Math.round(performance.now() - started);
      const content = response.choices[0]?.message?.content ?? "";
      const usage: NexusUsage = {
        promptTokens: response.usage?.prompt_tokens ?? 0,
        completionTokens: response.usage?.completion_tokens ?? 0,
        totalTokens: response.usage?.total_tokens ?? 0,
      };

      console.log(
        `[Nexus auto] ${options.label ?? "response"} in ${latencyMs}ms (prompt: ${usage.promptTokens} tok, completion: ${usage.completionTokens} tok)`,
      );

      const data = parseJsonContent(content) as T;
      return { data, latencyMs, usage, content };
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        const delay = 500 * 2 ** attempt;
        console.warn(
          `[Nexus auto] attempt ${attempt + 1} failed: ${errorMessage(error)}; retrying in ${delay}ms`,
        );
        await sleep(delay);
      }
    }
  }

  throw new Error(
    `Fireworks Nexus call failed after ${retries + 1} attempts: ${errorMessage(lastError)}`,
  );
}
