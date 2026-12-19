// ─────────────────────────────────────────────────────────────────────────────
// audio.ts
//
// Downloads a Telegram voice note / audio message and transcribes it natively
// using Gemini's Interactions API (inline audio data — no Whisper API needed).
// The resulting transcript is handed straight to runAgent() in ai.ts.
// ─────────────────────────────────────────────────────────────────────────────

import { downloadTelegramFile } from "./telegram";
import { createInteraction, extractOutputText, GEMINI_AGENT_MODEL } from "./gemini";

export type TranscriptionResult = {
  text: string;
  confidence: "high" | "low";
};

const TRANSCRIPTION_PROMPT =
  "Transcribe this voice note verbatim in its original spoken language(s) (English, Malay, or mixed code-switching). Keep numbers and Malaysian Ringgit (RM) amounts accurate. Output ONLY the transcript text with no preamble, quotes, or commentary. If the audio is silent or completely unintelligible, output an empty string.";

export async function transcribeVoiceNote(
  fileId: string,
  telegramBotToken: string,
  geminiApiKey: string,
  fallbackMimeType?: string
): Promise<TranscriptionResult> {
  let base64: string;
  let mimeType: string;

  try {
    const file = await downloadTelegramFile(fileId, telegramBotToken, fallbackMimeType ?? "audio/ogg");
    base64 = file.base64;
    mimeType = file.mimeType;
  } catch (e) {
    console.log("❌ Voice note download failed:", e);
    return { text: "", confidence: "low" };
  }

  const interaction = await createInteraction(
    {
      model: GEMINI_AGENT_MODEL,
      input: [
        { type: "text", text: TRANSCRIPTION_PROMPT },
        { type: "audio", data: base64, mime_type: mimeType },
      ],
      generation_config: {
        thinking_level: "minimal",
        max_output_tokens: 1024,
      },
      store: false,
    },
    geminiApiKey,
    { timeoutMs: 25_000 }
  );

  const text = extractOutputText(interaction) ?? "";
  const confidence: "high" | "low" = text.length >= 4 ? "high" : "low";
  return { text, confidence };
}
