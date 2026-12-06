// ─────────────────────────────────────────────────────────────────────────────
// gemini.ts
//
// Lightweight Cloudflare Workers client for the Gemini Interactions API (v1).
// Uses native fetch() directly against https://generativelanguage.googleapis.com/v1/interactions
// so the Worker stays dependency-free and avoids Node-runtime bundling overhead.
// ─────────────────────────────────────────────────────────────────────────────

const GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1/interactions";

export const GEMINI_AGENT_MODEL       = "gemini-4-hydrogen";
export const GEMINI_FALLBACK_MODEL    = "gemini-3.5-flash-lite";
export const GEMINI_PERSONALITY_MODEL = "gemini-3.5-flash-lite";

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
  };
  store?: boolean;
};

export type GeminiInteraction = {
  id: string;
  status: string;
  steps?: GeminiStep[];
  errors?: unknown[];
};

async function postInteraction(
  request: CreateInteractionRequest,
  apiKey: string
): Promise<{ status: number; data: GeminiInteraction | null; errorText?: string }> {
  try {
    const response = await fetch(GEMINI_INTERACTIONS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        store: false,
        ...request,
      }),
    });

    if (!response.ok) {
      return { status: response.status, data: null, errorText: await response.text() };
    }

    return { status: response.status, data: (await response.json()) as GeminiInteraction };
  } catch (e) {
    console.log("❌ Gemini API call failed:", e);
    return { status: 0, data: null };
  }
}

/**
 * Calls POST /v1/interactions with `store: false` by default so personal
 * spending prompts and receipts are not persisted on Google's interaction store.
 * Automatically falls back to GEMINI_FALLBACK_MODEL on transient 503/429 spikes.
 */
export async function createInteraction(
  request: CreateInteractionRequest,
  apiKey: string
): Promise<GeminiInteraction | null> {
  const first = await postInteraction(request, apiKey);
  if (first.data) return first.data;

  if (
    (first.status === 503 || first.status === 429) &&
    request.model !== GEMINI_FALLBACK_MODEL
  ) {
    console.log(
      `⚠️ Gemini ${request.model} returned ${first.status}, falling back to ${GEMINI_FALLBACK_MODEL}`
    );
    const fallback = await postInteraction(
      { ...request, model: GEMINI_FALLBACK_MODEL },
      apiKey
    );
    if (fallback.data) return fallback.data;
    if (fallback.status) {
      console.log("❌ Gemini fallback API error:", fallback.status, fallback.errorText);
    }
    return null;
  }

  if (first.status) {
    console.log("❌ Gemini API error:", first.status, first.errorText);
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
