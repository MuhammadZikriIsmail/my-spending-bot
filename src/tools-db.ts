import { drizzle } from "drizzle-orm/d1";
import { eq, and, like, sql } from "drizzle-orm";
import * as schema from "./schema";

function db(d1: D1Database) {
  return drizzle(d1, { schema });
}

export type UserRecord = {
  id: number;
  phone_number: string;
};

export type SummaryRow = { category: string; subcategory: string; total: number };
export type ListRow    = { amount: number; category: string; subcategory: string; description: string; expense_date: string };

export type QueryResult =
  | { mode: "summary"; rows: SummaryRow[] }
  | { mode: "total";   total: number }
  | { mode: "count";   count: number }
  | { mode: "list";    rows: ListRow[] };

export type MalaysiaDateContext = {
  today: string; // YYYY-MM-DD
  weekday: string;
  hour: number;
  day: number;
  month: number;
  year: number;
  previousMonth: number;
  previousMonthYear: number;
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function getMalaysiaDateContext(referenceDate: Date = new Date()): MalaysiaDateContext {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kuala_Lumpur",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
    weekday: "long",
  });
  const parts = formatter.formatToParts(referenceDate);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? "";

  const year = parseInt(get("year"), 10);
  const month = parseInt(get("month"), 10);
  const day = parseInt(get("day"), 10);
  const rawHour = parseInt(get("hour"), 10);
  const hour = rawHour === 24 ? 0 : rawHour;
  const weekday = get("weekday") || WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];

  const previousMonth = month === 1 ? 12 : month - 1;
  const previousMonthYear = month === 1 ? year - 1 : year;
  const today = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

  return { today, weekday, hour, day, month, year, previousMonth, previousMonthYear };
}

function validateCalendarDate(y: number, m: number, d: number, rawDate: string): string | null {
  if (isNaN(d) || isNaN(m) || isNaN(y)) {
    return `Date "${rawDate}" contains non-numeric parts.`;
  }
  if (m < 1 || m > 12) {
    return `Month ${m} is invalid in "${rawDate}". Must be 1–12.`;
  }
  if (d < 1 || d > 31) {
    return `Day ${d} is invalid in "${rawDate}". Must be 1–31.`;
  }
  if (y < 2000 || y > 2100) {
    return `Year ${y} is out of range. Use a year between 2000–2100.`;
  }
  const dateObj = new Date(Date.UTC(y, m - 1, d));
  if (
    dateObj.getUTCFullYear() !== y ||
    dateObj.getUTCMonth() + 1 !== m ||
    dateObj.getUTCDate() !== d
  ) {
    return `"${rawDate}" is not a valid calendar date.`;
  }
  return null;
}

/**
 * Parses an expense date in either ISO `YYYY-MM-DD` (preferred for LLM tool calls
 * and receipt extraction) or legacy `dd/mm` / `dd/mm/yyyy` format.
 * Defaults to today (Asia/Kuala_Lumpur) when null/empty.
 */
export function parseExpenseDate(
  rawDate: string | null | undefined,
  referenceDate: Date = new Date()
): { date: string; error: string | null } {
  const { today, year } = getMalaysiaDateContext(referenceDate);

  const trimmed = rawDate?.trim();
  if (!trimmed) return { date: today, error: null };

  // ISO format: YYYY-MM-DD
  const isoMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(trimmed);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    const m = parseInt(isoMatch[2], 10);
    const d = parseInt(isoMatch[3], 10);
    const err = validateCalendarDate(y, m, d, trimmed);
    if (err) return { date: today, error: err };
    return {
      date: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
      error: null,
    };
  }

  // Slash format: dd/mm or dd/mm/yyyy
  const parts = trimmed.split("/");
  if (parts.length < 2 || parts.length > 3) {
    return { date: today, error: `Invalid date format "${trimmed}". Use YYYY-MM-DD, dd/mm, or dd/mm/yyyy.` };
  }

  const d = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  const y = parts.length === 3 ? parseInt(parts[2], 10) : year;

  const err = validateCalendarDate(y, m, d, trimmed);
  if (err) return { date: today, error: err };

  return {
    date: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
    error: null,
  };
}

export async function dbGetUserByTelegramId(
  d1: D1Database,
  telegramId: string
): Promise<UserRecord | null> {
  return (
    (await db(d1)
      .select({ id: schema.users.id, phone_number: schema.users.phone_number })
      .from(schema.users)
      .where(eq(schema.users.telegram_id, telegramId))
      .get()) ?? null
  );
}

/**
 * Atomically records a Telegram update_id.
 * Returns true if this is a brand-new update, false if it was already processed.
 */
export async function dbRecordProcessedUpdate(
  d1: D1Database,
  updateId: number
): Promise<boolean> {
  const inserted = await db(d1)
    .insert(schema.processedUpdates)
    .values({ update_id: updateId })
    .onConflictDoNothing()
    .returning({ update_id: schema.processedUpdates.update_id })
    .get();
  return Boolean(inserted);
}

export async function dbInsertExpense(
  d1: D1Database,
  params: {
    user_id: number;
    amount: number;
    category: string;
    subcategory: string;
    description: string;
    tags: string;
    expense_date: string;
  }
): Promise<void> {
  await db(d1).insert(schema.expenses).values(params);
}

export async function dbGetLastExpense(
  d1: D1Database,
  userId: number
): Promise<{ id: number; amount: number; description: string | null } | null> {
  return (
    (await db(d1)
      .select({
        id: schema.expenses.id,
        amount: schema.expenses.amount,
        description: schema.expenses.description,
      })
      .from(schema.expenses)
      .where(eq(schema.expenses.user_id, userId))
      .orderBy(sql`${schema.expenses.id} DESC`)
      .limit(1)
      .get()) ?? null
  );
}

export async function dbDeleteExpense(d1: D1Database, id: number): Promise<void> {
  await db(d1).delete(schema.expenses).where(eq(schema.expenses.id, id));
}

export async function dbGetAiRule(
  d1: D1Database,
  userId: number,
  ruleName: string
): Promise<string | null> {
  const rule = await db(d1)
    .select({ value: schema.aiRules.value })
    .from(schema.aiRules)
    .where(and(eq(schema.aiRules.user_id, userId), eq(schema.aiRules.rule_name, ruleName)))
    .get();
  return rule?.value ?? null;
}

export async function dbGetBudgetRule(d1: D1Database, userId: number): Promise<string | null> {
  return dbGetAiRule(d1, userId, "budget");
}

export async function dbGetPersonalityRule(d1: D1Database, userId: number): Promise<string | null> {
  return dbGetAiRule(d1, userId, "personality");
}

export async function dbGetCategoriesText(d1: D1Database, userId: number): Promise<string> {
  return (await dbGetBudgetRule(d1, userId)) ?? "- Other: Undefined";
}

export async function dbQueryExpenses(
  d1: D1Database,
  userId: number,
  params: {
    mode: "summary" | "total" | "count" | "list";
    month: number | null;
    year: number | null;
    category: string | null;
    tag: string | null;
  }
): Promise<QueryResult> {
  const orm = db(d1);

  const monthStr = params.month ? String(params.month).padStart(2, "0") : null;
  const yearStr  = params.year  ? String(params.year) : null;

  const conditions = and(
    eq(schema.expenses.user_id, userId),
    params.category ? eq(schema.expenses.category, params.category)               : undefined,
    params.tag      ? like(schema.expenses.tags, `%${params.tag.toLowerCase()}%`) : undefined,
    monthStr ? sql`strftime('%m', ${schema.expenses.expense_date}) = ${monthStr}` : undefined,
    yearStr  ? sql`strftime('%Y', ${schema.expenses.expense_date}) = ${yearStr}`  : undefined,
  );

  if (params.mode === "summary") {
    const rows = await orm
      .select({
        category:    schema.expenses.category,
        subcategory: schema.expenses.subcategory,
        total:       sql<number>`SUM(${schema.expenses.amount})`,
      })
      .from(schema.expenses)
      .where(conditions)
      .groupBy(schema.expenses.category, schema.expenses.subcategory)
      .orderBy(schema.expenses.category, sql`SUM(${schema.expenses.amount}) DESC`)
      .all();
    return { mode: "summary", rows: rows.map(r => ({ ...r, subcategory: r.subcategory ?? "" })) };
  }

  if (params.mode === "total") {
    const row = await orm
      .select({ total: sql<number>`SUM(${schema.expenses.amount})` })
      .from(schema.expenses)
      .where(conditions)
      .get();
    return { mode: "total", total: row?.total ?? 0 };
  }

  if (params.mode === "count") {
    const row = await orm
      .select({ count: sql<number>`COUNT(*)` })
      .from(schema.expenses)
      .where(conditions)
      .get();
    return { mode: "count", count: row?.count ?? 0 };
  }

  const rows = await orm
    .select({
      amount:       schema.expenses.amount,
      category:     schema.expenses.category,
      subcategory:  schema.expenses.subcategory,
      description:  schema.expenses.description,
      expense_date: schema.expenses.expense_date,
    })
    .from(schema.expenses)
    .where(conditions)
    .orderBy(sql`${schema.expenses.expense_date} DESC`)
    .all();

  return {
    mode: "list",
    rows: rows.map(r => ({
      amount:       r.amount,
      category:     r.category,
      subcategory:  r.subcategory ?? "",
      description:  r.description ?? "",
      expense_date: r.expense_date,
    })),
  };
}

/**
 * Returns the user's most recent expense amounts (default: last 30), used
 * by validation.ts as context for anomaly detection on receipt totals.
 */
export async function dbGetRecentAmounts(
  d1: D1Database,
  userId: number,
  limit: number = 30
): Promise<number[]> {
  const rows = await db(d1)
    .select({ amount: schema.expenses.amount })
    .from(schema.expenses)
    .where(eq(schema.expenses.user_id, userId))
    .orderBy(sql`${schema.expenses.id} DESC`)
    .limit(limit)
    .all();

  return rows.map(r => r.amount);
}

export type MonthlyTotalRow = { month: number; total: number; count: number };
export type WeeklyTotalRow  = { week: number; total: number; count: number };

export type MonthlyReportData = {
  month: number;
  year: number;
  previousMonth: number;
  previousMonthYear: number;
  totalAmount: number;
  transactionCount: number;
  activeDays: number;
  previousMonthTotal: number;
  categories: SummaryRow[];
  topExpenses: ListRow[];
  weeklyTotals: WeeklyTotalRow[];
  budgetJson: string | null;
};

export type YearlyReportData = {
  year: number;
  totalAmount: number;
  transactionCount: number;
  monthlyTotals: MonthlyTotalRow[];
  categories: SummaryRow[];
  topExpenses: ListRow[];
  budgetJson: string | null;
};

export async function dbGetMonthlyReportData(
  d1: D1Database,
  userId: number,
  month: number,
  year: number
): Promise<MonthlyReportData> {
  const orm = db(d1);
  const monthStr = String(month).padStart(2, "0");
  const yearStr  = String(year);

  const previousMonth = month === 1 ? 12 : month - 1;
  const previousMonthYear = month === 1 ? year - 1 : year;
  const prevMonthStr = String(previousMonth).padStart(2, "0");
  const prevYearStr  = String(previousMonthYear);

  const monthCond = and(
    eq(schema.expenses.user_id, userId),
    sql`strftime('%m', ${schema.expenses.expense_date}) = ${monthStr}`,
    sql`strftime('%Y', ${schema.expenses.expense_date}) = ${yearStr}`
  );

  const prevMonthCond = and(
    eq(schema.expenses.user_id, userId),
    sql`strftime('%m', ${schema.expenses.expense_date}) = ${prevMonthStr}`,
    sql`strftime('%Y', ${schema.expenses.expense_date}) = ${prevYearStr}`
  );

  const [totalsRow, prevTotalsRow, categoryRows, topRows, weekRows, budgetJson] = await Promise.all([
    orm
      .select({
        total:      sql<number>`COALESCE(SUM(${schema.expenses.amount}), 0)`,
        count:      sql<number>`COUNT(*)`,
        activeDays: sql<number>`COUNT(DISTINCT ${schema.expenses.expense_date})`,
      })
      .from(schema.expenses)
      .where(monthCond)
      .get(),
    orm
      .select({
        total: sql<number>`COALESCE(SUM(${schema.expenses.amount}), 0)`,
      })
      .from(schema.expenses)
      .where(prevMonthCond)
      .get(),
    orm
      .select({
        category:    schema.expenses.category,
        subcategory: schema.expenses.subcategory,
        total:       sql<number>`SUM(${schema.expenses.amount})`,
      })
      .from(schema.expenses)
      .where(monthCond)
      .groupBy(schema.expenses.category, schema.expenses.subcategory)
      .orderBy(sql`SUM(${schema.expenses.amount}) DESC`)
      .all(),
    orm
      .select({
        amount:       schema.expenses.amount,
        category:     schema.expenses.category,
        subcategory:  schema.expenses.subcategory,
        description:  schema.expenses.description,
        expense_date: schema.expenses.expense_date,
      })
      .from(schema.expenses)
      .where(monthCond)
      .orderBy(sql`${schema.expenses.amount} DESC, ${schema.expenses.expense_date} DESC`)
      .limit(5)
      .all(),
    orm
      .select({
        week:  sql<number>`CASE WHEN CAST(strftime('%d', ${schema.expenses.expense_date}) AS INTEGER) <= 7 THEN 1 WHEN CAST(strftime('%d', ${schema.expenses.expense_date}) AS INTEGER) <= 14 THEN 2 WHEN CAST(strftime('%d', ${schema.expenses.expense_date}) AS INTEGER) <= 21 THEN 3 ELSE 4 END`,
        total: sql<number>`SUM(${schema.expenses.amount})`,
        count: sql<number>`COUNT(*)`,
      })
      .from(schema.expenses)
      .where(monthCond)
      .groupBy(sql`CASE WHEN CAST(strftime('%d', ${schema.expenses.expense_date}) AS INTEGER) <= 7 THEN 1 WHEN CAST(strftime('%d', ${schema.expenses.expense_date}) AS INTEGER) <= 14 THEN 2 WHEN CAST(strftime('%d', ${schema.expenses.expense_date}) AS INTEGER) <= 21 THEN 3 ELSE 4 END`)
      .orderBy(sql`1 ASC`)
      .all(),
    dbGetBudgetRule(d1, userId),
  ]);

  return {
    month,
    year,
    previousMonth,
    previousMonthYear,
    totalAmount: Number(totalsRow?.total ?? 0),
    transactionCount: Number(totalsRow?.count ?? 0),
    activeDays: Number(totalsRow?.activeDays ?? 0),
    previousMonthTotal: Number(prevTotalsRow?.total ?? 0),
    categories: categoryRows.map(r => ({
      category: r.category,
      subcategory: r.subcategory ?? "",
      total: Number(r.total ?? 0),
    })),
    topExpenses: topRows.map(r => ({
      amount: Number(r.amount),
      category: r.category,
      subcategory: r.subcategory ?? "",
      description: r.description ?? "",
      expense_date: r.expense_date,
    })),
    weeklyTotals: weekRows.map(r => ({
      week: Number(r.week),
      total: Number(r.total ?? 0),
      count: Number(r.count ?? 0),
    })),
    budgetJson,
  };
}

export async function dbGetYearlyReportData(
  d1: D1Database,
  userId: number,
  year: number
): Promise<YearlyReportData> {
  const orm = db(d1);
  const yearStr = String(year);

  const yearCond = and(
    eq(schema.expenses.user_id, userId),
    sql`strftime('%Y', ${schema.expenses.expense_date}) = ${yearStr}`
  );

  const [totalsRow, monthlyRows, categoryRows, topRows, budgetJson] = await Promise.all([
    orm
      .select({
        total: sql<number>`COALESCE(SUM(${schema.expenses.amount}), 0)`,
        count: sql<number>`COUNT(*)`,
      })
      .from(schema.expenses)
      .where(yearCond)
      .get(),
    orm
      .select({
        month: sql<number>`CAST(strftime('%m', ${schema.expenses.expense_date}) AS INTEGER)`,
        total: sql<number>`SUM(${schema.expenses.amount})`,
        count: sql<number>`COUNT(*)`,
      })
      .from(schema.expenses)
      .where(yearCond)
      .groupBy(sql`CAST(strftime('%m', ${schema.expenses.expense_date}) AS INTEGER)`)
      .orderBy(sql`1 ASC`)
      .all(),
    orm
      .select({
        category:    schema.expenses.category,
        subcategory: schema.expenses.subcategory,
        total:       sql<number>`SUM(${schema.expenses.amount})`,
      })
      .from(schema.expenses)
      .where(yearCond)
      .groupBy(schema.expenses.category, schema.expenses.subcategory)
      .orderBy(sql`SUM(${schema.expenses.amount}) DESC`)
      .all(),
    orm
      .select({
        amount:       schema.expenses.amount,
        category:     schema.expenses.category,
        subcategory:  schema.expenses.subcategory,
        description:  schema.expenses.description,
        expense_date: schema.expenses.expense_date,
      })
      .from(schema.expenses)
      .where(yearCond)
      .orderBy(sql`${schema.expenses.amount} DESC, ${schema.expenses.expense_date} DESC`)
      .limit(5)
      .all(),
    dbGetBudgetRule(d1, userId),
  ]);

  return {
    year,
    totalAmount: Number(totalsRow?.total ?? 0),
    transactionCount: Number(totalsRow?.count ?? 0),
    monthlyTotals: monthlyRows.map(r => ({
      month: Number(r.month),
      total: Number(r.total ?? 0),
      count: Number(r.count ?? 0),
    })),
    categories: categoryRows.map(r => ({
      category: r.category,
      subcategory: r.subcategory ?? "",
      total: Number(r.total ?? 0),
    })),
    topExpenses: topRows.map(r => ({
      amount: Number(r.amount),
      category: r.category,
      subcategory: r.subcategory ?? "",
      description: r.description ?? "",
      expense_date: r.expense_date,
    })),
    budgetJson,
  };
}

