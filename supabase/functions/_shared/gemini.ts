import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  ThinkingLevel,
  Type,
  type FunctionDeclaration,
} from "npm:@google/genai@^3.6.1";

export { FunctionCallingConfigMode, ThinkingLevel, Type, type FunctionDeclaration };

export const DEFAULT_TEXT_MODEL = "gemini-4-hydrogen";
export const LITE_TEXT_MODEL = "gemini-3.1-flash-lite";
export const TRANSCRIBE_MODEL = "gemini-3.5-transcribe";
export const IMAGE_MODEL = "gemini-3.1-flash-lite-image";

const ALLOWED_TEXT_MODELS = new Set([
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-argon",
  "gemini-3.1-flash-lite",
  "gemini-3.1-pro-preview",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
]);

const LEGACY_MODEL_ALIASES: Record<string, string> = {
  "google/gemini-2.5-flash-lite": LITE_TEXT_MODEL,
  "google/gemini-2.5-flash": LITE_TEXT_MODEL,
  "google/gemini-3-flash-preview": LITE_TEXT_MODEL,
  "openai/gpt-5-nano": LITE_TEXT_MODEL,
  "openai/gpt-5-mini": LITE_TEXT_MODEL,
  "google/gemini-2.5-pro": DEFAULT_TEXT_MODEL,
  "openai/gpt-5": DEFAULT_TEXT_MODEL,
};

/**
 * Normalizes legacy DB/config model identifiers (e.g. "google/gemini-2.5-flash",
 * "google/gemini-3-flash-preview") to a supported @google/genai model alias.
 */
export function resolveGeminiModel(requested?: string | null, fallbackModel = LITE_TEXT_MODEL): string {
  if (!requested || typeof requested !== "string") return fallbackModel;
  const trimmed = requested.trim();
  if (ALLOWED_TEXT_MODELS.has(trimmed)) return trimmed;
  if (LEGACY_MODEL_ALIASES[trimmed]) return LEGACY_MODEL_ALIASES[trimmed];
  return fallbackModel;
}

function buildThinkingConfig(
  model: string,
  level?: "minimal" | "low" | "medium" | "high",
): Record<string, unknown> | undefined {
  // gemini-2.5-* does not use thinkingLevel enum
  if (model.startsWith("gemini-2.5")) return undefined;

  if (model === "gemini-3.1-flash-lite") {
    const map: Record<string, ThinkingLevel> = {
      minimal: ThinkingLevel.MINIMAL,
      low: ThinkingLevel.LOW,
      medium: ThinkingLevel.MEDIUM,
      high: ThinkingLevel.HIGH,
    };
    return { thinkingLevel: map[level ?? "minimal"] ?? ThinkingLevel.MINIMAL };
  }

  // gemini-4-* and gemini-3.1-pro-preview reject ThinkingLevel.MINIMAL -> use LOW by default
  const map: Record<string, ThinkingLevel> = {
    minimal: ThinkingLevel.LOW,
    low: ThinkingLevel.LOW,
    medium: ThinkingLevel.MEDIUM,
    high: ThinkingLevel.HIGH,
  };
  return { thinkingLevel: map[level ?? "low"] ?? ThinkingLevel.LOW };
}

export function hasGeminiApiKey(): boolean {
  return Boolean(Deno.env.get("GEMINI_API_KEY"));
}

export function getGeminiClient(): GoogleGenAI {
  const apiKey = Deno.env.get("GEMINI_API_KEY");
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured");
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function parseJsonFromGemini<T = any>(raw: string | undefined | null, fallback?: T): T {
  let clean = (raw ?? "").trim();
  if (clean.startsWith("```")) {
    clean = clean.replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```\s*$/, "").trim();
  }
  if (!clean && fallback !== undefined) return fallback;
  return JSON.parse(clean) as T;
}

export function getGeminiHttpStatus(err: unknown): number | null {
  const anyErr = err as any;
  const status = Number(anyErr?.status ?? anyErr?.code);
  if (status === 429 || status === 402 || status === 403 || status === 400 || status === 404) {
    return status;
  }
  const msg = String(anyErr?.message ?? err ?? "");
  if (msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED")) return 429;
  if (msg.includes("403") || msg.includes("PERMISSION_DENIED")) return 403;
  if (msg.includes("400") || msg.includes("API_KEY_INVALID")) return 400;
  return null;
}

export interface GenerateTextOptions {
  model?: string | null;
  systemInstruction?: string;
  contents: any;
  jsonMode?: boolean;
  responseSchema?: any;
  timeoutMs?: number;
  maxOutputTokens?: number;
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
}

export async function generateWithGemini(opts: GenerateTextOptions): Promise<string> {
  const ai = getGeminiClient();
  const model = resolveGeminiModel(opts.model, LITE_TEXT_MODEL);
  const config: Record<string, unknown> = {};
  if (opts.systemInstruction) config.systemInstruction = opts.systemInstruction;
  if (opts.jsonMode || opts.responseSchema) config.responseMimeType = "application/json";
  if (opts.responseSchema) config.responseSchema = opts.responseSchema;
  if (opts.maxOutputTokens && opts.maxOutputTokens > 0) {
    config.maxOutputTokens = opts.maxOutputTokens;
  }
  const thinkingConfig = buildThinkingConfig(model, opts.thinkingLevel);
  if (thinkingConfig) config.thinkingConfig = thinkingConfig;

  const requestPromise = ai.models.generateContent({
    model,
    contents: opts.contents,
    ...(Object.keys(config).length ? { config } : {}),
  });

  const response = opts.timeoutMs
    ? await Promise.race([
        requestPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Gemini timeout after ${opts.timeoutMs}ms`)), opts.timeoutMs)
        ),
      ])
    : await requestPromise;

  return (response.text ?? "").trim();
}

export interface CallToolOptions {
  model?: string | null;
  systemInstruction?: string;
  contents: any;
  functionDeclarations: FunctionDeclaration[];
  allowedFunctionNames?: string[];
  maxOutputTokens?: number;
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
}

export async function callGeminiTool(opts: CallToolOptions): Promise<{
  name: string | null;
  args: Record<string, any> | null;
  text: string;
}> {
  const ai = getGeminiClient();
  const model = resolveGeminiModel(opts.model, LITE_TEXT_MODEL);
  const thinkingConfig = buildThinkingConfig(model, opts.thinkingLevel);
  const response = await ai.models.generateContent({
    model,
    contents: opts.contents,
    config: {
      ...(opts.systemInstruction ? { systemInstruction: opts.systemInstruction } : {}),
      ...(opts.maxOutputTokens && opts.maxOutputTokens > 0 ? { maxOutputTokens: opts.maxOutputTokens } : {}),
      ...(thinkingConfig ? { thinkingConfig } : {}),
      tools: [{ functionDeclarations: opts.functionDeclarations }],
      toolConfig: {
        functionCallingConfig: {
          mode: FunctionCallingConfigMode.ANY,
          ...(opts.allowedFunctionNames?.length
            ? { allowedFunctionNames: opts.allowedFunctionNames }
            : {}),
        },
      },
    },
  });

  const fc = response.functionCalls?.[0];
  return {
    name: fc?.name ?? null,
    args: (fc?.args as Record<string, any> | undefined) ?? null,
    text: (response.text ?? "").trim(),
  };
}

export async function transcribeAudioWithGemini(
  audioBase64OrBytes: string | Uint8Array,
  mimeType: string,
  prompt = "Transcris fidèlement cet audio dans sa langue d'origine. Renvoie UNIQUEMENT la transcription, sans commentaire ni guillemets.",
): Promise<string | null> {
  const ai = getGeminiClient();
  const data = typeof audioBase64OrBytes === "string"
    ? audioBase64OrBytes
    : bytesToBase64(audioBase64OrBytes);
  const cleanMime = (mimeType || "audio/ogg").split(";")[0].trim() || "audio/ogg";

  const response = await ai.models.generateContent({
    model: TRANSCRIBE_MODEL,
    contents: {
      parts: [
        {
          inlineData: {
            mimeType: cleanMime,
            data,
          },
        },
        { text: prompt },
      ],
    },
  });

  const text = (response.text ?? "").trim();
  return text || null;
}

export async function generateImageWithGemini(
  prompt: string,
): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  const ai = getGeminiClient();
  const response = await ai.models.generateContent({
    model: IMAGE_MODEL,
    contents: {
      parts: [{ text: prompt }],
    },
  });

  for (const part of response.candidates?.[0]?.content?.parts ?? []) {
    if (part.inlineData?.data) {
      const mimeType = part.inlineData.mimeType ?? "image/png";
      const bin = atob(part.inlineData.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return { bytes, mimeType };
    }
  }
  return null;
}
