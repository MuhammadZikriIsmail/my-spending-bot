// ─────────────────────────────────────────────────────────────────────────────
// report.ts
//
// Monthly and annual spending reports with deterministic SQL aggregations +
// concise Gemini AI analysis (spending drivers, trends, budget health, and
// actionable savings suggestions). Fails open if AI analysis times out or fails
// so the user always gets their exact numbers.
// ─────────────────────────────────────────────────────────────────────────────

import { createInteraction, extractOutputText, GEMINI_AGENT_MODEL } from "./gemini";
import {
  dbGetMonthlyReportData,
  dbGetYearlyReportData,
  getMalaysiaDateContext,
  type MonthlyReportData,
  type SummaryRow,
  type YearlyReportData,
} from "./tools-db";

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const MONTH_ALIASES: Record<string, number> = {
  jan: 1, january: 1, januari: 1,
  feb: 2, february: 2, februari: 2,
  mar: 3, march: 3, mac: 3,
  apr: 4, april: 4,
  may: 5, mei: 5,
  jun: 6, june: 6,
  jul: 7, july: 7, julai: 7,
  aug: 8, august: 8, ogos: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, oktober: 10,
  nov: 11, november: 11,
  dec: 12, december: 12, disember: 12,
};

export type ParsedReportTarget =
  | { scope: "month"; month: number; year: number }
  | { scope: "year"; year: number };

export type ParsedBudgetTotals = {
  total: number;
  categories: Record<string, number>;
};

/**
 * Parses slash-command arguments for `/report`:
 *   - `` / `month` / `bulan`         → current month
 *   - `last` / `lepas` / `prev`      → previous month (with Jan rollover)
 *   - `year` / `tahun` / `annual`    → current year
 *   - `last year` / `tahun lepas`    → previous year
 *   - `2026`                         → full year 2026
 *   - `11` / `nov` / `mac`           → that month in current year
 *   - `2026-11` / `11/2026`          → specific month + year
 */
export function parseReportArgs(
  rawArgs: string,
  referenceDate: Date = new Date()
): ParsedReportTarget {
  const ctx = getMalaysiaDateContext(referenceDate);
  const arg = rawArgs.trim().toLowerCase();

  if (!arg || arg === "month" || arg === "bulan" || arg === "bulan ni" || arg === "this month") {
    return { scope: "month", month: ctx.month, year: ctx.year };
  }

  if (arg === "last" || arg === "lepas" || arg === "prev" || arg === "bulan lepas" || arg === "last month") {
    return { scope: "month", month: ctx.previousMonth, year: ctx.previousMonthYear };
  }

  if (arg === "year" || arg === "yearly" || arg === "annual" || arg === "tahun" || arg === "tahun ni" || arg === "this year") {
    return { scope: "year", year: ctx.year };
  }

  if (arg === "last year" || arg === "tahun lepas" || arg === "prev year") {
    return { scope: "year", year: ctx.year - 1 };
  }

  // Exact 4-digit year, e.g. "2026"
  const yearOnly = /^(\d{4})$/.exec(arg);
  if (yearOnly) {
    const y = parseInt(yearOnly[1], 10);
    if (y >= 2000 && y <= 2100) return { scope: "year", year: y };
  }

  // YYYY-MM or YYYY/MM
  const ym = /^(\d{4})[-/](\d{1,2})$/.exec(arg);
  if (ym) {
    const y = parseInt(ym[1], 10);
    const m = parseInt(ym[2], 10);
    if (y >= 2000 && y <= 2100 && m >= 1 && m <= 12) {
      return { scope: "month", month: m, year: y };
    }
  }

  // MM/YYYY or MM-YYYY
  const my = /^(\d{1,2})[-/](\d{4})$/.exec(arg);
  if (my) {
    const m = parseInt(my[1], 10);
    const y = parseInt(my[2], 10);
    if (y >= 2000 && y <= 2100 && m >= 1 && m <= 12) {
      return { scope: "month", month: m, year: y };
    }
  }

  // Month number 1-12
  const monthNum = /^(\d{1,2})$/.exec(arg);
  if (monthNum) {
    const m = parseInt(monthNum[1], 10);
    if (m >= 1 && m <= 12) return { scope: "month", month: m, year: ctx.year };
  }

  // Month name with optional year, e.g. "nov" or "mac 2025"
  const nameMatch = /^([a-z]+)(?:\s+(\d{4}))?$/.exec(arg);
  if (nameMatch && MONTH_ALIASES[nameMatch[1]]) {
    const m = MONTH_ALIASES[nameMatch[1]];
    const y = nameMatch[2] ? parseInt(nameMatch[2], 10) : ctx.year;
    if (y >= 2000 && y <= 2100) return { scope: "month", month: m, year: y };
  }

  return { scope: "month", month: ctx.month, year: ctx.year };
}

export function parseBudgetTotals(budgetJson: string | null): ParsedBudgetTotals | null {
  if (!budgetJson) return null;
  try {
    const parsed = JSON.parse(budgetJson);
    const root = parsed?.budget ?? parsed;
    if (!root || typeof root !== "object") return null;

    const categories: Record<string, number> = {};
    let computedTotal = 0;

    for (const [key, val] of Object.entries(root)) {
      if (key === "total" || typeof val !== "object" || val === null) continue;
      const catTotal = Number((val as Record<string, unknown>).total ?? 0);
      if (Number.isFinite(catTotal) && catTotal > 0) {
        categories[key] = catTotal;
        computedTotal += catTotal;
      }
    }

    const total = Number(root.total ?? computedTotal);
    if (!Number.isFinite(total) || total <= 0) return null;

    return { total, categories };
  } catch {
    return null;
  }
}

type CategoryAggregate = {
  category: string;
  total: number;
  sharePct: number;
  topSubcategories: { subcategory: string; total: number }[];
};

function aggregateByCategory(rows: SummaryRow[], grandTotal: number): CategoryAggregate[] {
  const map = new Map<string, { total: number; subs: { subcategory: string; total: number }[] }>();
  for (const row of rows) {
    const entry = map.get(row.category) ?? { total: 0, subs: [] };
    entry.total += row.total;
    if (row.subcategory) {
      entry.subs.push({ subcategory: row.subcategory, total: row.total });
    }
    map.set(row.category, entry);
  }

  return [...map.entries()]
    .map(([category, info]) => ({
      category,
      total: info.total,
      sharePct: grandTotal > 0 ? (info.total / grandTotal) * 100 : 0,
      topSubcategories: info.subs.sort((a, b) => b.total - a.total).slice(0, 3),
    }))
    .sort((a, b) => b.total - a.total);
}

function findBudgetForCategory(budget: ParsedBudgetTotals | null, category: string): number | null {
  if (!budget) return null;
  if (budget.categories[category] != null) return budget.categories[category];
  const lower = category.toLowerCase();
  for (const [k, v] of Object.entries(budget.categories)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

function formatRM(amount: number): string {
  return `RM${amount.toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatShortDate(dateStr: string): string {
  const [, m, d] = dateStr.split("-");
  const mIdx = parseInt(m, 10) - 1;
  return `${parseInt(d, 10)} ${MONTH_NAMES[mIdx] ?? m}`;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function formatMonthlyReportHeader(
  data: MonthlyReportData,
  referenceDate: Date = new Date()
): string {
  const ctx = getMalaysiaDateContext(referenceDate);
  const periodLabel = `${MONTH_NAMES[data.month - 1]} ${data.year}`;
  const prevLabel = `${MONTH_NAMES[data.previousMonth - 1]} ${data.previousMonthYear}`;
  const isCurrentMonth = data.year === ctx.year && data.month === ctx.month;
  const elapsedDays = isCurrentMonth ? Math.max(ctx.day, 1) : daysInMonth(data.year, data.month);
  const dailyAvg = data.totalAmount / elapsedDays;

  const budget = parseBudgetTotals(data.budgetJson);
  const categories = aggregateByCategory(data.categories, data.totalAmount);

  const lines: string[] = [
    `📊 *Monthly Spending Report — ${periodLabel}*`,
    "",
    `💰 *Total:* ${formatRM(data.totalAmount)} (${data.transactionCount} transaction${data.transactionCount === 1 ? "" : "s"})`,
    `📆 *Daily avg:* ${formatRM(dailyAvg)}/day (${data.activeDays} active day${data.activeDays === 1 ? "" : "s"})`,
  ];

  if (data.previousMonthTotal > 0) {
    const diff = data.totalAmount - data.previousMonthTotal;
    const pct = (diff / data.previousMonthTotal) * 100;
    const arrow = diff > 0 ? "📈" : diff < 0 ? "📉" : "➡️";
    const sign = diff > 0 ? "+" : "";
    lines.push(`${arrow} *vs ${prevLabel}:* ${sign}${pct.toFixed(1)}% (${formatRM(data.previousMonthTotal)})`);
  }

  if (budget) {
    const usedPct = (data.totalAmount / budget.total) * 100;
    const remaining = budget.total - data.totalAmount;
    const status = remaining >= 0
      ? `${formatRM(remaining)} left`
      : `over by ${formatRM(Math.abs(remaining))}`;
    const icon = remaining >= 0 ? "🎯" : "🚨";
    lines.push(`${icon} *Budget:* ${formatRM(data.totalAmount)} / ${formatRM(budget.total)} (${usedPct.toFixed(0)}% · ${status})`);
  }

  lines.push("", "*By Category:*");
  for (const cat of categories.slice(0, 8)) {
    const catBudget = findBudgetForCategory(budget, cat.category);
    const budgetTag = catBudget != null
      ? ` · ${((cat.total / catBudget) * 100).toFixed(0)}% of ${formatRM(catBudget)}`
      : "";
    lines.push(`• *${cat.category}:* ${formatRM(cat.total)} (${cat.sharePct.toFixed(0)}%${budgetTag})`);
  }

  if (data.topExpenses.length) {
    lines.push("", "*Top Expenses:*");
    for (const item of data.topExpenses.slice(0, 5)) {
      const label = item.description || item.subcategory || item.category;
      lines.push(`• ${formatRM(item.amount)} · ${label} (${formatShortDate(item.expense_date)})`);
    }
  }

  return lines.join("\n");
}

export function formatYearlyReportHeader(data: YearlyReportData): string {
  const activeMonths = data.monthlyTotals.length;
  const monthlyAvg = activeMonths > 0 ? data.totalAmount / activeMonths : 0;
  const categories = aggregateByCategory(data.categories, data.totalAmount);
  const budget = parseBudgetTotals(data.budgetJson);

  const sortedMonths = [...data.monthlyTotals].sort((a, b) => b.total - a.total);
  const highest = sortedMonths[0];
  const lowest = sortedMonths[sortedMonths.length - 1];

  const lines: string[] = [
    `📆 *Annual Spending Report — ${data.year}*`,
    "",
    `💰 *Total:* ${formatRM(data.totalAmount)} (${data.transactionCount} transaction${data.transactionCount === 1 ? "" : "s"})`,
    `📊 *Monthly avg:* ${formatRM(monthlyAvg)}/mo (${activeMonths} active month${activeMonths === 1 ? "" : "s"})`,
  ];

  if (highest) {
    lines.push(`🔺 *Highest month:* ${MONTH_NAMES[highest.month - 1]} (${formatRM(highest.total)})`);
  }
  if (lowest && activeMonths > 1) {
    lines.push(`🔻 *Lowest month:* ${MONTH_NAMES[lowest.month - 1]} (${formatRM(lowest.total)})`);
  }
  if (budget && activeMonths > 0) {
    const proratedBudget = budget.total * activeMonths;
    const pct = (data.totalAmount / proratedBudget) * 100;
    lines.push(`🎯 *vs Monthly Budget (${activeMonths} mo):* ${pct.toFixed(0)}% of ${formatRM(proratedBudget)}`);
  }

  lines.push("", "*Monthly Breakdown:*");
  for (const m of data.monthlyTotals) {
    lines.push(`• ${MONTH_NAMES[m.month - 1]}: ${formatRM(m.total)} (${m.count})`);
  }

  lines.push("", "*Top Categories:*");
  for (const cat of categories.slice(0, 8)) {
    const topSub = cat.topSubcategories[0];
    const subHint = topSub ? ` — top: ${topSub.subcategory} ${formatRM(topSub.total)}` : "";
    lines.push(`• *${cat.category}:* ${formatRM(cat.total)} (${cat.sharePct.toFixed(0)}%${subHint})`);
  }

  if (data.topExpenses.length) {
    lines.push("", "*Biggest Expenses:*");
    for (const item of data.topExpenses.slice(0, 5)) {
      const label = item.description || item.subcategory || item.category;
      lines.push(`• ${formatRM(item.amount)} · ${label} (${formatShortDate(item.expense_date)})`);
    }
  }

  return lines.join("\n");
}

async function generateAiAnalysis(
  scope: "month" | "year",
  periodLabel: string,
  payload: Record<string, unknown>,
  geminiApiKey: string
): Promise<string | null> {
  if (!geminiApiKey) return null;

  const systemInstruction = `You are a sharp, practical personal finance analyst for a Malaysian user (currency: RM).
Given aggregated ${scope === "year" ? "annual" : "monthly"} spending JSON for ${periodLabel}, write a concise spending analysis for Telegram.

Output 4 short bullet points using "• " (keep the entire response under 900 characters):
1. *Top Drivers:* What dominated spending and any notable concentration.
2. *Trend & Pacing:* ${scope === "year" ? "Seasonal spikes, highest vs lowest months, and overall trajectory." : "Month-over-month shift, weekly pacing (week 1-4), or end-of-month projection if mid-month."}
3. *Budget & Watchouts:* Categories over/near budget or standout big-ticket items (if no budget is set, highlight discretionary spikes).
4. *Actionable Tips:* 2 concrete, realistic ways to optimize spending next ${scope === "year" ? "year" : "month"} based on the actual categories.

STRICT RULES:
- ONLY cite numbers present in the JSON. Never invent figures or transactions.
- Use single *bold* (not **bold**), no markdown headings (#), no intro/outro fluff.`;

  const interaction = await createInteraction(
    {
      model: GEMINI_AGENT_MODEL,
      system_instruction: systemInstruction,
      input: JSON.stringify(payload),
      generation_config: {
        thinking_level: "low",
        max_output_tokens: 1500,
      },
      store: false,
    },
    geminiApiKey,
    { timeoutMs: 20_000 }
  );

  return extractOutputText(interaction);
}

export async function generateMonthlyReport(
  d1: D1Database,
  userId: number,
  month: number,
  year: number,
  geminiApiKey: string
): Promise<string> {
  const data = await dbGetMonthlyReportData(d1, userId, month, year);
  const periodLabel = `${MONTH_NAMES[month - 1]} ${year}`;

  if (data.transactionCount === 0) {
    return `No spending records found for *${periodLabel}* yet.`;
  }

  const header = formatMonthlyReportHeader(data);
  const budget = parseBudgetTotals(data.budgetJson);
  const categories = aggregateByCategory(data.categories, data.totalAmount);

  const aiPayload = {
    period: periodLabel,
    total_rm: Number(data.totalAmount.toFixed(2)),
    transactions: data.transactionCount,
    active_days: data.activeDays,
    previous_month: `${MONTH_NAMES[data.previousMonth - 1]} ${data.previousMonthYear}`,
    previous_month_total_rm: Number(data.previousMonthTotal.toFixed(2)),
    monthly_budget: budget,
    weekly_spend: data.weeklyTotals.map(w => ({
      week: `Week ${w.week}`,
      total_rm: Number(w.total.toFixed(2)),
      count: w.count,
    })),
    categories: categories.slice(0, 10).map(c => ({
      category: c.category,
      total_rm: Number(c.total.toFixed(2)),
      share_pct: Number(c.sharePct.toFixed(1)),
      budget_rm: findBudgetForCategory(budget, c.category),
      top_subcategories: c.topSubcategories.map(s => ({
        name: s.subcategory,
        total_rm: Number(s.total.toFixed(2)),
      })),
    })),
    top_expenses: data.topExpenses.map(e => ({
      amount_rm: Number(e.amount.toFixed(2)),
      category: e.category,
      description: e.description || e.subcategory,
      date: e.expense_date,
    })),
  };

  const analysis = await generateAiAnalysis("month", periodLabel, aiPayload, geminiApiKey);
  if (!analysis) return header;

  return `${header}\n\n🧠 *Analysis & Insights*\n${analysis}`;
}

export async function generateYearlyReport(
  d1: D1Database,
  userId: number,
  year: number,
  geminiApiKey: string
): Promise<string> {
  const data = await dbGetYearlyReportData(d1, userId, year);
  const periodLabel = String(year);

  if (data.transactionCount === 0) {
    return `No spending records found for *${year}* yet.`;
  }

  const header = formatYearlyReportHeader(data);
  const budget = parseBudgetTotals(data.budgetJson);
  const categories = aggregateByCategory(data.categories, data.totalAmount);

  const aiPayload = {
    year,
    total_rm: Number(data.totalAmount.toFixed(2)),
    transactions: data.transactionCount,
    active_months: data.monthlyTotals.length,
    monthly_avg_rm: Number((data.totalAmount / Math.max(data.monthlyTotals.length, 1)).toFixed(2)),
    monthly_budget_reference: budget,
    monthly_totals: data.monthlyTotals.map(m => ({
      month: MONTH_NAMES[m.month - 1],
      total_rm: Number(m.total.toFixed(2)),
      count: m.count,
    })),
    categories: categories.slice(0, 10).map(c => ({
      category: c.category,
      total_rm: Number(c.total.toFixed(2)),
      share_pct: Number(c.sharePct.toFixed(1)),
      top_subcategories: c.topSubcategories.map(s => ({
        name: s.subcategory,
        total_rm: Number(s.total.toFixed(2)),
      })),
    })),
    top_expenses: data.topExpenses.map(e => ({
      amount_rm: Number(e.amount.toFixed(2)),
      category: e.category,
      description: e.description || e.subcategory,
      date: e.expense_date,
    })),
  };

  const analysis = await generateAiAnalysis("year", periodLabel, aiPayload, geminiApiKey);
  if (!analysis) return header;

  return `${header}\n\n🧠 *Analysis & Insights*\n${analysis}`;
}
