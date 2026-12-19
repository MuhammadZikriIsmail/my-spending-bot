// ─────────────────────────────────────────────────────────────────────────────
// gemini.ts
//
// Lightweight Cloudflare Workers client for the Gemini Interactions API (v1).
// Uses native fetch() directly against https://generativelanguage.googleapis.com/v1/interactions
// so the Worker stays dependency-free and avoids Node-runtime bundling overhead.
// ─────────────────────────────────────────────────────────────────────────────

const GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1/interactions";

export const GEMINI_AGENT_MODEL       = "gemini-3.5-flash-lite";
export const GEMINI_FALLBACK_MODEL    = "gemini-4-hydrogen";
export const GEMINI_PERSONALITY_MODEL = "gemini-3.5-flash-lite";

const DEFAULT_TIMEOUT_MS = 15_000;
const RETRYABLE_STATUSES = new Set([0, 429, 500, 502, 503, 504]);

export type GeminiThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh";

export type GeminiContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mime_type: string }
  | { type: "audio"; data: string; mime_type: string }
  | { type: "document"; data: string; mime_type: string };

export type GeminiUserInputStep = {
  type: "user_input";
  content: GeminiContent[];
};

export type GeminiModelOutputStep = {
  type: "model_output";
  content?: GeminiContent[];
};

export type GeminiFunctionCallStep = {
  type: "function_call";
  id: string;
  name: string;
  arguments: Record<string, any>;
};

export type GeminiFunctionResultStep = {
  type: "function_result";
  call_id: string;
  name: string;
  result: string;
  is_error?: boolean;
};

export type GeminiOtherStep = {
  type: string;
  [key: string]: unknown;
};

export type GeminiStep =
  | GeminiUserInputStep
  | GeminiModelOutputStep
  | GeminiFunctionCallStep
  | GeminiFunctionResultStep
  | GeminiOtherStep;

export type GeminiFunctionTool = {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type GeminiResponseFormat = {
  type: "text";
  mime_type: "application/json";
  schema: Record<string, unknown>;
};

export type CreateInteractionRequest = {
  model: string;
  input: string | GeminiContent[] | GeminiStep[];
  system_instruction?: string;
  tools?: readonly GeminiFunctionTool[];
  response_format?: GeminiResponseFormat;
  generation_config?: {
    max_output_tokens?: number;
    temperature?: number;
    thinking_level?: GeminiThinkingLevel;
  };
  store?: boolean;
};

export type GeminiInteraction = {
  id: string;
  status: string;
  steps?: GeminiStep[];
  errors?: unknown[];
};

/**
 * Normalizes model-specific generation_config constraints before sending:
 * - Gemini 4 models reject `thinking_level: "minimal"` (minimum is `"low"`)
 *   and disallow sampling params like `temperature`.
 */
export function sanitizeRequestForModel(
  request: CreateInteractionRequest
): CreateInteractionRequest {
  if (!request.model.startsWith("gemini-4-") || !request.generation_config) {
    return request;
  }

  const { temperature: _ignoredTemp, ...restConfig } = request.generation_config;
  if (restConfig.thinking_level === "minimal") {
    restConfig.thinking_level = "low";
  }

  return {
    ...request,
    generation_config: restConfig,
  };
}

async function postInteraction(
  request: CreateInteractionRequest,
  apiKey: string,
  timeoutMs: number
): Promise<{ status: number; data: GeminiInteraction | null; errorText?: string }> {
  const sanitized = sanitizeRequestForModel(request);
  const startedAt = Date.now();

  try {
    const response = await fetch(GEMINI_INTERACTIONS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        store: false,
        ...sanitized,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const elapsedMs = Date.now() - startedAt;

    if (!response.ok) {
      const errorText = await response.text();
      console.log(`⚠️ Gemini ${sanitized.model} HTTP ${response.status} (${elapsedMs}ms):`, errorText.slice(0, 300));
      return { status: response.status, data: null, errorText };
    }

    console.log(`⚡ Gemini ${sanitized.model} ok (${elapsedMs}ms)`);
    return { status: response.status, data: (await response.json()) as GeminiInteraction };
  } catch (e) {
    const elapsedMs = Date.now() - startedAt;
    console.log(`❌ Gemini ${sanitized.model} failed after ${elapsedMs}ms:`, e);
    return { status: 0, data: null };
  }
}

/**
 * Calls POST /v1/interactions with `store: false` by default so personal
 * spending prompts and receipts are not persisted on Google's interaction store.
 * Enforces a per-request timeout and automatically falls back to
 * GEMINI_FALLBACK_MODEL on timeouts, network errors, 429, or 5xx responses.
 */
export async function createInteraction(
  request: CreateInteractionRequest,
  apiKey: string,
  options?: { timeoutMs?: number }
): Promise<GeminiInteraction | null> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const first = await postInteraction(request, apiKey, timeoutMs);
  if (first.data) return first.data;

  if (
    RETRYABLE_STATUSES.has(first.status) &&
    request.model !== GEMINI_FALLBACK_MODEL
  ) {
    console.log(
      `⚠️ Gemini ${request.model} failed (status=${first.status}), falling back to ${GEMINI_FALLBACK_MODEL}`
    );
    const fallback = await postInteraction(
      { ...request, model: GEMINI_FALLBACK_MODEL },
      apiKey,
      Math.min(timeoutMs, 20_000)
    );
    if (fallback.data) return fallback.data;
    return null;
  }

  return null;
}

/**
 * Extracts combined text from the trailing `model_output` steps of an
 * Interaction response (matching the SDK's `interaction.output_text` helper).
 */
export function extractOutputText(interaction: GeminiInteraction | null): string | null {
  const steps = interaction?.steps;
  if (!steps?.length) return null;

  const chunks: string[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.type !== "model_output") {
      if (chunks.length > 0) break;
      continue;
    }
    const content = (step as GeminiModelOutputStep).content ?? [];
    const stepText = content
      .filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
      .map(c => c.text)
      .join("");
    if (stepText) chunks.unshift(stepText);
  }

  const joined = chunks.join("").trim();
  return joined || null;
}

/** Extracts all `function_call` steps returned in an Interaction response. */
export function extractFunctionCalls(interaction: GeminiInteraction | null): GeminiFunctionCallStep[] {
  const steps = interaction?.steps;
  if (!steps?.length) return [];
  return steps.filter(
    (s): s is GeminiFunctionCallStep =>
      s.type === "function_call" && typeof (s as GeminiFunctionCallStep).name === "string"
  );
}
