// ─────────────────────────────────────────────────────────────────────────────
// receipt.ts
//
// Unified multimodal receipt extractor for BOTH photos (image/*) and PDFs
// (application/pdf) using Gemini's native Interactions API + JSON schema
// response_format. Replaces the old Google Vision OCR + OpenAI Vision + unpdf
// multi-stage pipelines with a single source of truth.
// ─────────────────────────────────────────────────────────────────────────────

import { downloadTelegramFile } from "./telegram";
import { createInteraction, extractOutputText, GEMINI_AGENT_MODEL } from "./gemini";
import { getMalaysiaDateContext } from "./tools-db";

export type ExtractedExpense = {
  merchant: string | null;
  amount: number | null;
  date: string | null; // YYYY-MM-DD, or null if not found
  category: string | null;
  subcategory: string | null;
  description: string | null; // null unless a caption supplied extra context
  confidence: "high" | "medium" | "low";
  source: "gemini-image" | "gemini-pdf";
};

const RECEIPT_SCHEMA = {
  type: "object",
  properties: {
    merchant:    { type: "string", description: "Merchant or store name (omit if unclear)" },
    amount:      { type: "number", description: "Final payable total in RM (omit if unclear)" },
    date:        { type: "string", description: "Receipt date in YYYY-MM-DD format (omit if unclear)" },
    category:    { type: "string", description: "Top-level category from the user's categories" },
    subcategory: { type: "string", description: "Subcategory under the chosen category" },
    description: { type: "string", description: "Extra context from user caption if worth keeping (omit otherwise)" },
    confidence:  { type: "string", enum: ["high", "medium", "low"] },
  },
  required: ["confidence"],
};

function emptyResult(source: "gemini-image" | "gemini-pdf"): ExtractedExpense {
  return {
    merchant: null,
    amount: null,
    date: null,
    category: null,
    subcategory: null,
    description: null,
    confidence: "low",
    source,
  };
}

function buildReceiptPrompt(caption: string | null, categoriesBlock: string): string {
  const ctx = getMalaysiaDateContext();
  const captionBlock = caption
    ? `

The user attached this caption with the receipt — treat it as THEIR annotation, distinct from printed receipt text:
"${caption}"
Use it to fill in or override category, subcategory, description, or amount when the receipt is ambiguous or the caption explicitly overrides it (e.g. "RM20 only, split with friend" overrides a higher receipt total with 20).`
    : "";

  return `Extract a single expense from this Malaysian receipt/invoice (may be English, Malay, or mixed, and may include SST/GST or service charge lines).

Current date context (Malaysia): today=${ctx.today} (${ctx.weekday}).
Look for the FINAL payable total ("TOTAL", "JUMLAH", "GRAND TOTAL", "AMOUNT DUE", "JUMLAH BESAR") — prefer it over any subtotal before tax/service charge.
Format date as YYYY-MM-DD, or null if not clearly shown.

Choose the best matching category and subcategory from the user's expense categories below (fall back to "Other" only if nothing fits):
${categoriesBlock}${captionBlock}

Set "description" to null unless the caption added extra context worth keeping (e.g. "lunch with team", "split with roommate").
Set confidence:
- "low" if unreadable, blurry, cropped, or the total is genuinely ambiguous
- "medium" if you found a total but merchant/date are unclear
- "high" if merchant, total, and purchase nature are clear.`;
}

function stripJsonFences(raw: string): string {
  return raw.replace(/```json|```/gi, "").trim();
}

export async function extractExpenseFromMedia(
  fileId: string,
  mediaKind: "image" | "document",
  caption: string | null,
  categoriesBlock: string,
  telegramBotToken: string,
  geminiApiKey: string,
  fallbackMimeType?: string
): Promise<ExtractedExpense> {
  const source: "gemini-image" | "gemini-pdf" =
    mediaKind === "document" ? "gemini-pdf" : "gemini-image";

  let base64: string;
  let mimeType: string;

  try {
    const file = await downloadTelegramFile(
      fileId,
      telegramBotToken,
      fallbackMimeType ?? (mediaKind === "document" ? "application/pdf" : "image/jpeg")
    );
    base64 = file.base64;
    mimeType = file.mimeType;
  } catch (e) {
    console.log(`❌ Telegram ${mediaKind} download failed:`, e);
    return emptyResult(source);
  }

  const mediaBlock =
    mediaKind === "document"
      ? ({ type: "document", data: base64, mime_type: mimeType } as const)
      : ({ type: "image", data: base64, mime_type: mimeType } as const);

  const interaction = await createInteraction(
    {
      model: GEMINI_AGENT_MODEL,
      input: [
        { type: "text", text: buildReceiptPrompt(caption, categoriesBlock) },
        mediaBlock,
      ],
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: RECEIPT_SCHEMA,
      },
      generation_config: {
        thinking_level: "minimal",
        max_output_tokens: 2048,
      },
      store: false,
    },
    geminiApiKey,
    { timeoutMs: 25_000 }
  );

  const raw = extractOutputText(interaction);
  if (!raw) return emptyResult(source);

  try {
    const parsed = JSON.parse(stripJsonFences(raw));
    return {
      merchant:    typeof parsed.merchant === "string" && parsed.merchant.trim() ? parsed.merchant.trim() : null,
      amount:      typeof parsed.amount === "number" && Number.isFinite(parsed.amount) ? parsed.amount : null,
      date:        typeof parsed.date === "string" && parsed.date.trim() ? parsed.date.trim() : null,
      category:    typeof parsed.category === "string" && parsed.category.trim() ? parsed.category.trim() : null,
      subcategory: typeof parsed.subcategory === "string" && parsed.subcategory.trim() ? parsed.subcategory.trim() : null,
      description: typeof parsed.description === "string" && parsed.description.trim() ? parsed.description.trim() : null,
      confidence:  parsed.confidence === "high" || parsed.confidence === "medium" || parsed.confidence === "low"
        ? parsed.confidence
        : "low",
      source,
    };
  } catch (e) {
    console.log("❌ Failed to parse Gemini receipt JSON:", e, raw);
    return emptyResult(source);
  }
}
