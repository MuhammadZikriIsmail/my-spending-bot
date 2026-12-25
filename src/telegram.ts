// ─────────────────────────────────────────────────────────────────────────────
// telegram.ts
//
// Thin Telegram Bot API adapter for Cloudflare Workers:
//   - typing indicators (sendChatAction)
//   - formatted replies (Markdown-lite → Telegram HTML with plain-text fallback)
//   - two-step media downloads (getFile → bytes → base64)
// ─────────────────────────────────────────────────────────────────────────────

const TELEGRAM_API_BASE = "https://api.telegram.org";
const MAX_INLINE_FILE_BYTES = 15 * 1024 * 1024; // 15 MB (under Gemini's 20 MB inline limit)

export type TelegramUser = {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
};

export type TelegramChat = {
  id: number;
  type: string;
};

export type TelegramPhotoSize = {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
};

export type TelegramVoice = {
  file_id: string;
  duration: number;
  mime_type?: string;
  file_size?: number;
};

export type TelegramAudio = {
  file_id: string;
  duration?: number;
  mime_type?: string;
  file_name?: string;
  file_size?: number;
};

export type TelegramDocument = {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
};

export type TelegramMessage = {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date: number;
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  voice?: TelegramVoice;
  audio?: TelegramAudio;
  document?: TelegramDocument;
  video?: { file_id: string };
};

export type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
};

export async function sendChatAction(
  chatId: number | string,
  action: "typing" | "upload_document",
  botToken: string
): Promise<void> {
  try {
    const res = await fetch(`${TELEGRAM_API_BASE}/bot${botToken}/sendChatAction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, action }),
    });
    if (!res.ok) {
      console.log("❌ Telegram sendChatAction error:", res.status, await res.text());
    }
  } catch (e) {
    console.log("❌ Telegram sendChatAction failed:", e);
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Converts our Markdown-lite formatting (`*bold*`, `_italic_`, `` `code` ``)
 * into safe Telegram HTML without breaking on URLs, snake_case identifiers,
 * or merchant names containing `&`, `<`, `>`, `_`, or `*`.
 */
export function formatTextAsTelegramHtml(text: string): string {
  // Temporarily shield inline code spans and URLs so underscores/asterisks inside
  // them are escaped but never converted into <b>/<i> tags.
  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const idx = placeholders.push(html) - 1;
    return `\u0000PLACEHOLDER_${idx}\u0000`;
  };

  let out = text.replace(/`([^`\n]+)`/g, (_m, code: string) => stash(`<code>${escapeHtml(code)}</code>`));
  out = out.replace(/https?:\/\/[^\s]+/g, (url: string) => stash(escapeHtml(url)));

  out = escapeHtml(out);
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  out = out.replace(/(?<!\w)\*([^*\n]+)\*(?!\w)/g, "<b>$1</b>");
  out = out.replace(/(?<![\w/])_([^_\n]+)_(?![\w/])/g, "<i>$1</i>");

  return out.replace(/\u0000PLACEHOLDER_(\d+)\u0000/g, (_m, idx: string) => placeholders[Number(idx)] ?? "");
}

const TELEGRAM_MAX_MESSAGE_CHARS = 3800;

/**
 * Splits a long message along paragraph/line boundaries so each chunk stays
 * safely below Telegram's 4,096-character limit (leaving room for HTML tags).
 */
export function splitTelegramMessage(
  text: string,
  maxLength: number = TELEGRAM_MAX_MESSAGE_CHARS
): string[] {
  if (text.length <= maxLength) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf("\n\n", maxLength);
    if (splitAt < maxLength * 0.4) {
      splitAt = remaining.lastIndexOf("\n", maxLength);
    }
    if (splitAt < maxLength * 0.3) {
      splitAt = maxLength;
    }

    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

async function sendSingleTelegramMessage(
  chatId: number | string,
  text: string,
  botToken: string
): Promise<void> {
  const htmlBody = formatTextAsTelegramHtml(text);

  const res = await fetch(`${TELEGRAM_API_BASE}/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: htmlBody,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    }),
  });

  if (res.ok) return;

  console.log("⚠️ Telegram HTML send failed, falling back to plain text:", res.status, await res.text());

  const fallbackRes = await fetch(`${TELEGRAM_API_BASE}/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: true },
    }),
  });

  if (!fallbackRes.ok) {
    console.log("❌ Telegram plain-text send error:", fallbackRes.status, await fallbackRes.text());
  }
}

export async function sendTelegramMessage(
  chatId: number | string,
  text: string,
  botToken: string
): Promise<void> {
  const chunks = splitTelegramMessage(text);
  for (const chunk of chunks) {
    await sendSingleTelegramMessage(chatId, chunk, botToken);
  }
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function normalizeMimeType(
  providedMime: string | undefined,
  headerMime: string | null,
  filePath: string
): string {
  const cleanProvided = providedMime?.split(";")[0].trim().toLowerCase();
  if (cleanProvided && cleanProvided !== "application/octet-stream") {
    return cleanProvided;
  }

  const lowerPath = filePath.toLowerCase();
  if (lowerPath.endsWith(".pdf")) return "application/pdf";
  if (lowerPath.endsWith(".jpg") || lowerPath.endsWith(".jpeg")) return "image/jpeg";
  if (lowerPath.endsWith(".png")) return "image/png";
  if (lowerPath.endsWith(".webp")) return "image/webp";
  if (lowerPath.endsWith(".ogg") || lowerPath.endsWith(".oga")) return "audio/ogg";
  if (lowerPath.endsWith(".mp3")) return "audio/mp3";
  if (lowerPath.endsWith(".m4a") || lowerPath.endsWith(".mp4")) return "audio/m4a";
  if (lowerPath.endsWith(".wav")) return "audio/wav";

  const cleanHeader = headerMime?.split(";")[0].trim().toLowerCase();
  if (cleanHeader && cleanHeader !== "application/octet-stream") {
    return cleanHeader;
  }

  return "application/octet-stream";
}

export async function downloadTelegramFile(
  fileId: string,
  botToken: string,
  fallbackMimeType?: string
): Promise<{ base64: string; mimeType: string; sizeBytes: number }> {
  const metaRes = await fetch(
    `${TELEGRAM_API_BASE}/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`
  );
  if (!metaRes.ok) {
    throw new Error(`Telegram getFile failed: ${metaRes.status} ${await metaRes.text()}`);
  }

  const meta = (await metaRes.json()) as {
    ok: boolean;
    result?: { file_path?: string; file_size?: number };
  };
  const filePath = meta.result?.file_path;
  if (!meta.ok || !filePath) {
    throw new Error("Telegram getFile did not return a file_path");
  }
  if (meta.result?.file_size && meta.result.file_size > MAX_INLINE_FILE_BYTES) {
    throw new Error(`File too large (${meta.result.file_size} bytes); max supported is 15 MB`);
  }

  const fileRes = await fetch(`${TELEGRAM_API_BASE}/file/bot${botToken}/${filePath}`);
  if (!fileRes.ok) {
    throw new Error(`Telegram file download failed: ${fileRes.status}`);
  }

  const buffer = await fileRes.arrayBuffer();
  if (buffer.byteLength > MAX_INLINE_FILE_BYTES) {
    throw new Error(`Downloaded file too large (${buffer.byteLength} bytes); max supported is 15 MB`);
  }

  const mimeType = normalizeMimeType(
    fallbackMimeType,
    fileRes.headers.get("content-type"),
    filePath
  );

  return {
    base64: arrayBufferToBase64(buffer),
    mimeType,
    sizeBytes: buffer.byteLength,
  };
}
