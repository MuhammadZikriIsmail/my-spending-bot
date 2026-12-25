import {
  dbGetLastExpense,
  dbDeleteExpense,
  dbInsertExpense,
  dbQueryExpenses,
  dbGetBudgetRule,
  parseExpenseDate,
  getMalaysiaDateContext,
  type QueryResult,
  type UserRecord,
} from "./tools-db";

import {
  replyBatchInsertResult,
  replyUndoSuccess,
  replyUndoError,
  replyNothingToUndo,
  replyNoRecordsPeriod,
  replyQueryError,
  replyHelp,
  formatSummary,
  formatQueryRows,
  categoryEmoji,
} from "./replies";

import type { GeminiFunctionTool } from "./gemini";
import { generateMonthlyReport, generateYearlyReport } from "./report";

export const TOOL_DEFINITIONS: readonly GeminiFunctionTool[] = [
  {
    type: "function",
    name: "insert_expenses",
    description: `Save one or more new expenses from a single message. Understands English and Malay naturally.
ALWAYS use this tool even for a single expense — pass an array with exactly one item.
Split into separate items on newlines, commas, or "and"/"dan" when the user lists multiple expenses, e.g.:
  "Lunch 12.50, Coffee 7.90, Grab 18" → 3 separate items
  "Lunch 12.50\\nCoffee 7.90" → 2 separate items
Amount formats: "RM15", "rm 15", "15 ringgit", "15hg", "bayar 15", or just a number.
Date handling: pass "YYYY-MM-DD" when a date or relative day is mentioned — resolve words like "semalam", "yesterday", "2 days ago", "last Tuesday", or explicit dates like "15/5" using the "today" date in context. If no date is mentioned, omit expense_date or pass null.
Match category and subcategory to the user's expense categories from context whenever possible.
Generate tags in English, lowercase, per item: place name, food/item, payment context, category hints.`,
    parameters: {
      type: "object",
      properties: {
        expenses: {
          type: "array",
          description: "One entry per expense detected in the message, in the order they appeared.",
          items: {
            type: "object",
            properties: {
              amount:       { type: "number", description: "Expense amount in RM" },
              category:     { type: "string", description: "Top-level category matching the user's categories" },
              subcategory:  { type: "string", description: "Subcategory under the category" },
              description:  { type: "string", description: "Short description of the expense" },
              expense_date: { type: "string", description: "Resolved date as YYYY-MM-DD (or dd/mm), or null if today" },
              confidence:   { type: "string", enum: ["high", "medium", "low"] },
              tags:         { type: "array", items: { type: "string" }, description: "Lowercase English tags" },
            },
            required: ["amount", "category", "subcategory", "description", "confidence", "tags"],
          },
        },
      },
      required: ["expenses"],
    },
  },
  {
    type: "function",
    name: "query_expenses",
    description: `Query or summarise past expenses for a specific month.
mode:
  "summary" — full category+subcategory breakdown. Triggers: "summary", "summary bulan ni", "summary bulan lepas", "summary bulan [N]"
  "total"   — total amount spent. Triggers: "how much", "total", "berapa banyak", "jumlah"
  "count"   — how many records. Triggers: "how many times", "berapa kali"
  "list"    — list individual expenses (default)
Relative month resolution (use context values carefully — handles January rollover):
  "this month" / "bulan ni"    → month=current_month, year=current_year
  "last month" / "bulan lepas" → month=previous_month, year=previous_month_year
If the user did not specify a month or year, default to current_month and current_year from context.`,
    parameters: {
      type: "object",
      properties: {
        mode:     { type: "string", enum: ["summary", "total", "count", "list"] },
        month:    { type: "number", description: "Month number 1-12. Default to current_month from context if not specified." },
        year:     { type: "number", description: "4-digit year. Default to current_year from context if not specified." },
        category: { type: "string", description: "Exact category name or omit if not filtering by category" },
        tag:      { type: "string", description: "Place/food/item keyword or omit if not filtering by tag" },
      },
      required: ["mode", "month", "year"],
    },
  },
  {
    type: "function",
    name: "analyze_spending",
    description: `Generate a full spending report with AI analysis, trends, budget comparison, top expenses, and savings tips.
Use this whenever the user asks for a report, analysis, review, or insights — either for a month OR for a full year.
Triggers: "report", "analyze my spending", "spending analysis", "analisis perbelanjaan", "monthly report", "yearly report", "annual report", "report tahun ni", "report bulan ni", "report bulan lepas", "how did I spend this year".
scope:
  "month" — monthly report & analysis (requires month 1-12 and year; defaults to current_month/current_year; use previous_month/previous_month_year for "last month"/"bulan lepas")
  "year"  — full-year annual report & analysis (requires year; defaults to current_year; use current_year - 1 for "last year"/"tahun lepas")`,
    parameters: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["month", "year"] },
        month: { type: "number", description: "Month number 1-12 (used when scope is 'month')" },
        year:  { type: "number", description: "4-digit year, e.g. 2026" },
      },
      required: ["scope", "year"],
    },
  },
  {
    type: "function",
    name: "undo_last_expense",
    description: "Delete the most recently added expense. Triggers: 'undo', 'delete last', 'padam last'.",
    parameters: { type: "object", properties: {} },
  },
  {
    type: "function",
    name: "get_budget",
    description: "Show the user's budget plan and allocation. Triggers: 'budget', 'bajet', 'my budget', 'semak bajet', 'tengok budget', 'show budget'.",
    parameters: { type: "object", properties: {} },
  },
  {
    type: "function",
    name: "get_help",
    description: "Show the help message with available commands. Triggers: 'help', 'bantuan'.",
    parameters: { type: "object", properties: {} },
  },
  {
    type: "function",
    name: "get_dashboard_url",
    description: "Return the dashboard URL. Triggers: 'dashboard', 'buka dashboard', 'open dashboard', 'tengok dashboard'.",
    parameters: { type: "object", properties: {} },
  },
  {
    type: "function",
    name: "get_expenses_url",
    description: "Return the expense editing URL. Triggers: 'update', 'edit', 'betulkan', 'tukar', 'fix', 'salah rekod'.",
    parameters: { type: "object", properties: {} },
  },
];

export async function executeTool(
  toolName: string,
  rawParams: Record<string, any>,
  user: UserRecord,
  d1: D1Database,
  webUrl: string,
  geminiApiKey: string = ""
): Promise<string> {
  switch (toolName) {
    case "insert_expenses":
      return handleInsertExpenses(rawParams, user.id, d1);
    case "query_expenses":
      return handleQueryExpenses(rawParams, user.id, d1);
    case "analyze_spending":
      return handleAnalyzeSpending(rawParams, user.id, d1, geminiApiKey);
    case "undo_last_expense":
      return handleUndoLastExpense(user.id, d1);
    case "get_budget":
      return handleGetBudget(user.id, d1);
    case "get_help":
      return replyHelp();
    case "get_dashboard_url":
      return `Here's your spending dashboard 📊\n${webUrl}/${user.phone_number}/dashboard`;
    case "get_expenses_url":
      return `You can edit your expense records here ✏️\n${webUrl}/${user.phone_number}/expenses`;
    default:
      console.log("⚠️ Unknown tool called:", toolName);
      return "Didn't understand that. Type *help* to see what I can do.";
  }
}

async function handleInsertExpenses(
  rawParams: Record<string, any>,
  userId: number,
  d1: D1Database
): Promise<string> {
  const items = Array.isArray(rawParams.expenses) ? rawParams.expenses : [];
  if (!items.length) return "⚠️ Couldn't find any expenses in that message.";

  const saved: {
    amount: number;
    description: string;
    category: string;
    subcategory: string;
    tags: string;
    confidence: string;
    expense_date: string;
  }[] = [];
  const failed: { input: any; reason: string }[] = [];

  for (const item of items) {
    try {
      const amount = Number(item.amount);
      if (!amount || amount <= 0) {
        failed.push({ input: item, reason: `couldn't read the amount for "${item.description ?? "an item"}"` });
        continue;
      }

      const { date: expenseDate, error: dateError } = parseExpenseDate(item.expense_date ?? null);
      if (dateError) {
        failed.push({ input: item, reason: `"${item.description ?? "an item"}" — ${dateError}` });
        continue;
      }

      const category    = String(item.category ?? "Other");
      const subcategory = String(item.subcategory ?? "Other");
      const description = String(item.description ?? "");
      const confidence  = String(item.confidence ?? "medium");
      const tags = Array.isArray(item.tags)
        ? item.tags.map((t: string) => String(t).toLowerCase().trim()).filter(Boolean).join(",")
        : "";

      await dbInsertExpense(d1, {
        user_id: userId,
        amount,
        category,
        subcategory,
        description,
        tags,
        expense_date: expenseDate,
      });

      console.log("✅ Expense saved:", description, expenseDate);
      saved.push({ amount, description, category, subcategory, tags, confidence, expense_date: expenseDate });
    } catch (e) {
      console.log("❌ insert_expenses item error:", e, item);
      failed.push({ input: item, reason: "internal error saving this item" });
    }
  }

  return replyBatchInsertResult(saved, failed);
}

async function handleQueryExpenses(
  rawParams: Record<string, any>,
  userId: number,
  d1: D1Database
): Promise<string> {
  try {
    const ctx = getMalaysiaDateContext();
    const mode = (["summary", "total", "count", "list"].includes(rawParams.mode)
      ? rawParams.mode
      : "list") as "summary" | "total" | "count" | "list";

    const hasMonth = rawParams.month !== null && rawParams.month !== undefined && rawParams.month !== "";
    const hasYear  = rawParams.year  !== null && rawParams.year  !== undefined && rawParams.year  !== "";

    let month = hasMonth ? Number(rawParams.month) : ctx.month;
    let year  = hasYear  ? Number(rawParams.year)  : ctx.year;

    // Defensive guard if the model still computes current_month - 1 = 0 in January
    if (hasMonth && month === 0) {
      month = 12;
      year = (Number.isFinite(year) && year > 0 ? year : ctx.year) - 1;
    }
    if (!Number.isFinite(month) || month < 1 || month > 12) month = ctx.month;
    if (!Number.isFinite(year) || year < 2000 || year > 2100) year = ctx.year;

    const category = rawParams.category ? String(rawParams.category).trim() : null;
    const tag      = rawParams.tag      ? String(rawParams.tag).trim()      : null;

    const result: QueryResult = await dbQueryExpenses(d1, userId, { mode, month, year, category, tag });

    if (result.mode === "summary") {
      if (!result.rows.length) {
        return replyNoRecordsPeriod(String(month).padStart(2, "0"), String(year));
      }
      const monthNames = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
      const period = `${monthNames[month - 1]} ${year}`;

      const summaryData: Record<string, { subcategory: string; total: number }[]> = {};
      let grandTotal = 0;
      for (const row of result.rows) {
        (summaryData[row.category] ??= []).push({ subcategory: row.subcategory, total: row.total });
        grandTotal += row.total;
      }
      return formatSummary(period, summaryData, grandTotal);
    }

    if (result.mode === "total") return `Total: *RM${result.total.toFixed(2)}*`;
    if (result.mode === "count") return `Found *${result.count}* record${result.count === 1 ? "" : "s"}.`;
    if (result.mode === "list")  return formatQueryRows(result.rows);

    return replyQueryError();
  } catch (e) {
    console.log("❌ query_expenses error:", e);
    return replyQueryError();
  }
}

async function handleAnalyzeSpending(
  rawParams: Record<string, any>,
  userId: number,
  d1: D1Database,
  geminiApiKey: string
): Promise<string> {
  try {
    const ctx = getMalaysiaDateContext();
    const scope = rawParams.scope === "year" ? "year" : "month";

    const hasYear = rawParams.year !== null && rawParams.year !== undefined && rawParams.year !== "";
    let year = hasYear ? Number(rawParams.year) : ctx.year;
    if (!Number.isFinite(year) || year < 2000 || year > 2100) year = ctx.year;

    if (scope === "year") {
      return await generateYearlyReport(d1, userId, year, geminiApiKey);
    }

    const hasMonth = rawParams.month !== null && rawParams.month !== undefined && rawParams.month !== "";
    let month = hasMonth ? Number(rawParams.month) : ctx.month;
    if (hasMonth && month === 0) {
      month = 12;
      year = year - 1;
    }
    if (!Number.isFinite(month) || month < 1 || month > 12) month = ctx.month;

    return await generateMonthlyReport(d1, userId, month, year, geminiApiKey);
  } catch (e) {
    console.log("❌ analyze_spending error:", e);
    return "❌ Couldn't generate your spending report right now. Please try again.";
  }
}

async function handleUndoLastExpense(userId: number, d1: D1Database): Promise<string> {
  try {
    const last = await dbGetLastExpense(d1, userId);
    if (!last) return replyNothingToUndo();
    await dbDeleteExpense(d1, last.id);
    return replyUndoSuccess(last.amount, last.description ?? "");
  } catch (e) {
    console.log("❌ undo_last_expense error:", e);
    return replyUndoError();
  }
}

async function handleGetBudget(userId: number, d1: D1Database): Promise<string> {
  try {
    const value = await dbGetBudgetRule(d1, userId);
    if (!value) return "No budget set yet. Set your budget via the dashboard.";
    let parsed: any;
    try { parsed = JSON.parse(value); }
    catch { return "❌ Budget data is corrupted. Please reset it via the dashboard."; }
    return formatBudgetSummary(parsed.budget ?? parsed);
  } catch (e) {
    console.log("❌ get_budget error:", e);
    return "❌ Couldn't fetch your budget. Please try again.";
  }
}

function formatBudgetSummary(budget: Record<string, any>): string {
  const grandTotal: number = budget.total ?? 0;
  const lines: string[] = [`💰 *Budget Summary*`, ""];

  for (const [key, value] of Object.entries(budget)) {
    if (key === "total" || typeof value !== "object" || value === null) continue;
    const catTotal: number = value.total ?? 0;
    const items: Record<string, number> = value.items ?? {};
    lines.push(`${categoryEmoji(key)} *${key}* — RM${catTotal.toFixed(2)}`);
    for (const [itemName, itemAmount] of Object.entries(items)) {
      lines.push(`  • ${itemName}: RM${Number(itemAmount).toFixed(2)}`);
    }
    lines.push("");
  }

  lines.push(`💳 *Total Budget: RM${grandTotal.toFixed(2)}*`);
  return lines.join("\n").trim();
}
