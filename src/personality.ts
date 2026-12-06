// ─────────────────────────────────────────────────────────────────────────────
// personality.ts
//
// Applies a per-user "personality" skin on top of an already-finalized reply
// string using a fast, narrow Gemini call (gemini-3.5-flash-lite).
// Fails open: any error returns the original reply untouched.
// ─────────────────────────────────────────────────────────────────────────────

import { createInteraction, extractOutputText, GEMINI_PERSONALITY_MODEL } from "./gemini";

/**
 * Validates that raw `ai_rules.value` is valid JSON without enforcing a schema,
 * so the companion dashboard can save any persona JSON shape.
 */
export function parsePersonality(raw: string | null): string | null {
  if (!raw) return null;
  try {
    JSON.parse(raw);
    return raw;
  } catch (e) {
    console.log("❌ Personality value is not valid JSON, skipping:", e);
    return null;
  }
}

/**
 * Skip long/structured replies (help text, full summaries) where rewriting
 * risks mangling formatting more than it adds value.
 */
export function shouldApplyPersonality(reply: string): boolean {
  if (!reply) return false;
  if (reply.length > 600) return false;
  return true;
}

function buildPersonalitySystemPrompt(personalityJson: string): string {
  return `You will rewrite a message so it sounds like it's coming from a specific persona. The persona is described below as free-form JSON — interpret it however makes sense (name, age, language, tone, catchphrases, quirks, anything it contains) and fully embody it.

PERSONA:
${personalityJson}

STRICT RULES — DO NOT BREAK THESE:
1. NEVER change, remove, add, or round any number, amount, date, URL, category name, or subcategory name from the original message. Every figure and link must appear unchanged.
2. NEVER invent new facts, expenses, or data that weren't in the original message.
3. Keep the same overall information — restyle tone and language, don't summarize or omit content.
4. Keep it roughly the same length as the original — don't pad it into a long story.
5. Output ONLY the rewritten message. No preamble, no explanation, no surrounding quotes.`;
}

export async function applyPersonality(
  reply: string,
  personalityJson: string | null,
  geminiApiKey: string
): Promise<string> {
  if (!personalityJson) return reply;
  if (!shouldApplyPersonality(reply)) return reply;

  const interaction = await createInteraction(
    {
      model: GEMINI_PERSONALITY_MODEL,
      system_instruction: buildPersonalitySystemPrompt(personalityJson),
      input: reply,
      generation_config: { max_output_tokens: 512 },
      store: false,
    },
    geminiApiKey
  );

  return extractOutputText(interaction) || reply;
}
