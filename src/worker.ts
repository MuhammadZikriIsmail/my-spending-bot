import { Hono } from "hono";
import {
  sendChatAction,
  sendTelegramMessage,
  type TelegramMessage,
  type TelegramUpdate,
} from "./telegram";
import { runAgent } from "./ai";
import { executeTool } from "./tools";
import {
  dbGetCategoriesText,
  dbGetRecentAmounts,
  dbGetUserByTelegramId,
  dbInsertExpense,
  dbRecordProcessedUpdate,
  parseExpenseDate,
  type UserRecord,
} from "./tools-db";
import { transcribeVoiceNote } from "./audio";
import { extractExpenseFromMedia } from "./receipt";
import { validateExtractedExpense } from "./validation";
import { parseReportArgs } from "./report";
import {
  replyHelp,
  replyInsertError,
  replyReceiptExtractionFailed,
  replyReceiptSaved,
} from "./replies";

export type Env = {
  DB: D1Database;
  GEMINI_API_KEY: string;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  TELEGRAM_ALLOWED_USER_ID: string;
  WEB_URL: string;
};

export const app = new Hono<{ Bindings: Env }>();

app.get("/", (c) => c.text("OK", 200));

app.post("/telegram", async (c) => {
  // 1. Verify Telegram webhook secret header
  const secretHeader = c.req.header("X-Telegram-Bot-Api-Secret-Token");
  if (!c.env.TELEGRAM_WEBHOOK_SECRET || secretHeader !== c.env.TELEGRAM_WEBHOOK_SECRET) {
    console.log("❌ Invalid Telegram webhook secret");
    return c.text("Unauthorized", 401);
  }

  let update: TelegramUpdate;
  try {
    update = await c.req.json<TelegramUpdate>();
  } catch (e) {
    console.log("❌ Failed to parse Telegram JSON body", e);
    return c.text("Bad Request", 400);
  }

  const msg = update?.message;
  const senderId = msg?.from?.id;
  if (!msg || senderId == null) return c.text("OK", 200);

  // 2. Single-user allowlist check (return 200 silently so Telegram won't retry)
  const allowedIds = (c.env.TELEGRAM_ALLOWED_USER_ID ?? "")
    .split(",")
    .map(id => id.trim())
    .filter(Boolean);
  if (!allowedIds.includes(String(senderId))) {
    console.log("🚫 Ignored message from unauthorized Telegram user:", senderId);
    return c.text("OK", 200);
  }

  // 3. Deduplicate retried webhook updates
  if (typeof update.update_id === "number") {
    const isNew = await dbRecordProcessedUpdate(c.env.DB, update.update_id);
    if (!isNew) {
      console.log("🔁 Skipping duplicate Telegram update_id:", update.update_id);
      return c.text("OK", 200);
    }
  }

  const chatId = msg.chat.id;
  await sendChatAction(chatId, "typing", c.env.TELEGRAM_BOT_TOKEN);

  // 4. Resolve linked D1 user row
  const user = await dbGetUserByTelegramId(c.env.DB, String(senderId));
  if (!user) {
    await sendTelegramMessage(
      chatId,
      `⚠️ Your Telegram ID (\`${senderId}\`) isn't linked to your spending account yet. Link it in D1 using:\n\`UPDATE users SET telegram_id = '${senderId}' WHERE phone_number = '<your_phone>';\``,
      c.env.TELEGRAM_BOT_TOKEN
    );
    return c.text("OK", 200);
  }

  // 5. Route by Telegram message type
  try {
    if (msg.text) {
      await handleText(msg.text, chatId, user, c.env);
    } else if (msg.voice) {
      await handleAudio(msg.voice.file_id, msg.voice.mime_type, chatId, user, c.env);
    } else if (msg.audio) {
      await handleAudio(msg.audio.file_id, msg.audio.mime_type, chatId, user, c.env);
    } else if (msg.photo?.length) {
      const largest = msg.photo[msg.photo.length - 1];
      await handleReceiptMedia(largest.file_id, "image", msg.caption?.trim() || null, "image/jpeg", chatId, user, c.env);
    } else if (msg.document) {
      await handleDocument(msg, chatId, user, c.env);
    } else if (msg.video) {
      await replyToUser("📹 I can't read videos yet — please send the receipt as a photo or PDF instead!", chatId, user, c.env);
    } else {
      console.log("❓ Unsupported Telegram message payload:", senderId);
      await replyToUser("I can only understand text, photos, PDFs, and voice notes right now.", chatId, user, c.env);
    }
  } catch (e) {
    console.log("❌ Unhandled error processing Telegram message:", user.id, e);
    await sendTelegramMessage(chatId, "❌ Something went wrong. Please try again.", c.env.TELEGRAM_BOT_TOKEN);
  }

  return c.text("OK", 200);
});

async function handleText(
  rawText: string,
  chatId: number,
  user: UserRecord,
  env: Env
): Promise<void> {
  const text = rawText.trim();
  if (!text) return;
  console.log("📩 Incoming text:", user.id, text);

  // Fast-path Telegram slash commands (avoids an unnecessary LLM round-trip)
  const rawFirstToken = text.split(/\s+/)[0];
  const slashCommand = rawFirstToken.toLowerCase().replace(/@\w+$/, "");
  const commandArgs = text.slice(rawFirstToken.length).trim();

  switch (slashCommand) {
    case "/start":
    case "/help":
      await sendTelegramMessage(chatId, replyHelp(), env.TELEGRAM_BOT_TOKEN);
      return;
    case "/summary": {
      if (commandArgs) break; // Let runAgent parse arguments like "/summary bulan lepas"
      const reply = await executeTool("query_expenses", { mode: "summary" }, user, env.DB, env.WEB_URL);
      await replyToUser(reply, chatId, user, env);
      return;
    }
    case "/report": {
      const target = parseReportArgs(commandArgs);
      const reply = await executeTool("analyze_spending", target, user, env.DB, env.WEB_URL, env.GEMINI_API_KEY);
      await replyToUser(reply, chatId, user, env);
      return;
    }
    case "/year": {
      const target = parseReportArgs(commandArgs || "year");
      const reply = await executeTool("analyze_spending", target, user, env.DB, env.WEB_URL, env.GEMINI_API_KEY);
      await replyToUser(reply, chatId, user, env);
      return;
    }
    case "/budget": {
      const reply = await executeTool("get_budget", {}, user, env.DB, env.WEB_URL);
      await replyToUser(reply, chatId, user, env);
      return;
    }
    case "/undo": {
      const reply = await executeTool("undo_last_expense", {}, user, env.DB, env.WEB_URL);
      await replyToUser(reply, chatId, user, env);
      return;
    }
    case "/dashboard": {
      const reply = await executeTool("get_dashboard_url", {}, user, env.DB, env.WEB_URL);
      await replyToUser(reply, chatId, user, env);
      return;
    }
    case "/fix":
    case "/edit": {
      const reply = await executeTool("get_expenses_url", {}, user, env.DB, env.WEB_URL);
      await replyToUser(reply, chatId, user, env);
      return;
    }
  }

  const reply = await runAgent(text, user, {
    DB: env.DB,
    GEMINI_API_KEY: env.GEMINI_API_KEY,
    WEB_URL: env.WEB_URL,
  });
  await replyToUser(reply, chatId, user, env);
}

async function handleAudio(
  fileId: string,
  mimeType: string | undefined,
  chatId: number,
  user: UserRecord,
  env: Env
): Promise<void> {
  console.log("🎤 Incoming voice note:", user.id, fileId);

  const { text, confidence } = await transcribeVoiceNote(
    fileId,
    env.TELEGRAM_BOT_TOKEN,
    env.GEMINI_API_KEY,
    mimeType
  );
  if (confidence === "low" || !text) {
    console.log("⚠️ Voice note transcription low-confidence/empty:", user.id);
    await replyToUser(
      "⚠️ Couldn't understand that voice note clearly. Please try again, or type it instead.",
      chatId,
      user,
      env
    );
    return;
  }

  console.log("📝 Transcribed:", user.id, text);
  const reply = await runAgent(text, user, {
    DB: env.DB,
    GEMINI_API_KEY: env.GEMINI_API_KEY,
    WEB_URL: env.WEB_URL,
  });
  await replyToUser(reply, chatId, user, env);
}

async function handleDocument(
  msg: TelegramMessage,
  chatId: number,
  user: UserRecord,
  env: Env
): Promise<void> {
  const doc = msg.document!;
  const mimeType = doc.mime_type?.toLowerCase() ?? "";
  const caption = msg.caption?.trim() || null;

  if (mimeType === "application/pdf" || doc.file_name?.toLowerCase().endsWith(".pdf")) {
    await handleReceiptMedia(doc.file_id, "document", caption, "application/pdf", chatId, user, env);
    return;
  }

  if (mimeType.startsWith("image/")) {
    await handleReceiptMedia(doc.file_id, "image", caption, mimeType, chatId, user, env);
    return;
  }

  console.log("📄 Unsupported Telegram document type:", user.id, mimeType);
  await replyToUser(
    "I can only read PDF documents and receipt images right now — please send a PDF or photo of the receipt instead.",
    chatId,
    user,
    env
  );
}

async function handleReceiptMedia(
  fileId: string,
  mediaKind: "image" | "document",
  caption: string | null,
  mimeType: string,
  chatId: number,
  user: UserRecord,
  env: Env
): Promise<void> {
  console.log(`🧾 Incoming ${mediaKind} receipt:`, user.id, fileId, caption ?? "(no caption)");

  const [categoriesBlock, recentAmounts] = await Promise.all([
    dbGetCategoriesText(env.DB, user.id),
    dbGetRecentAmounts(env.DB, user.id),
  ]);

  const extracted = await extractExpenseFromMedia(
    fileId,
    mediaKind,
    caption,
    categoriesBlock,
    env.TELEGRAM_BOT_TOKEN,
    env.GEMINI_API_KEY,
    mimeType
  );

  const validation = validateExtractedExpense(extracted, recentAmounts);

  if (!validation.ok || extracted.amount == null) {
    console.log("⚠️ Receipt validation rejected extraction:", user.id, validation.warning);
    await replyToUser(replyReceiptExtractionFailed(), chatId, user, env);
    return;
  }

  const amount = extracted.amount;
  const description = extracted.merchant ?? extracted.description ?? "Receipt";
  const tags = [extracted.merchant, extracted.description]
    .filter((t): t is string => !!t)
    .map(t => t.toLowerCase());

  const { date: expenseDate } = parseExpenseDate(extracted.date);
  const category = extracted.category ?? "Other";
  const subcategory = extracted.subcategory ?? "Other";

  try {
    await dbInsertExpense(env.DB, {
      user_id: user.id,
      amount,
      category,
      subcategory,
      description,
      tags: tags.join(","),
      expense_date: expenseDate,
    });
  } catch (e) {
    console.log("❌ Receipt save failed:", user.id, e);
    await replyToUser(replyInsertError(), chatId, user, env);
    return;
  }

  const reply = replyReceiptSaved({
    merchant: extracted.merchant,
    amount,
    category,
    subcategory,
    expense_date: expenseDate,
    confidence: extracted.confidence,
    note: extracted.description,
    validationWarning: validation.warning,
  });
  await replyToUser(reply, chatId, user, env);
}

/**
 * Sends a reply via Telegram.
 * Personality rewriting (see `./personality.ts`) is intentionally disabled to
 * avoid extra D1 reads, Gemini token usage, and response latency.
 */
async function replyToUser(
  reply: string,
  chatId: number,
  _user: UserRecord,
  env: Env
): Promise<void> {
  await sendTelegramMessage(chatId, reply, env.TELEGRAM_BOT_TOKEN);
}

export default app;
