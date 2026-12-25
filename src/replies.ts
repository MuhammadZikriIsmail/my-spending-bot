export function replyInsertSuccess(data: {
  amount: number;
  description: string;
  category: string;
  subcategory: string;
  tags: string;
  confidence: string;
  expense_date: string;
}): string {
  const warning = data.confidence === "low"
    ? "\n❗ Low confidence — please verify."
    : data.confidence === "medium"
    ? "\n⚠️ Double check the details!"
    : "";
  const tags = data.tags ? `🏷️ ${data.tags}\n` : "";
  const date = formatDate(data.expense_date);
  return `✅ Saved! RM${data.amount.toFixed(2)} · ${data.description}${warning}

📂 ${data.category} > ${data.subcategory}
${tags}📅 ${date}`.trim();
}

export function replyInsertError(): string {
  return "❌ Failed to save your expense. Please try again.";
}

export function replyReceiptSaved(data: {
  merchant: string | null;
  amount: number;
  category: string | null;
  subcategory: string | null;
  expense_date: string | null;
  confidence: "high" | "medium" | "low";
  note: string | null;
  validationWarning: string | null;
}): string {
  const lines: string[] = ["✅ Receipt saved!", ""];
  if (data.merchant) lines.push(`Merchant: ${data.merchant}`);
  lines.push(`Amount: RM${data.amount.toFixed(2)}`);
  if (data.category) {
    const catLabel = data.subcategory && data.subcategory !== "Other"
      ? `${data.category} > ${data.subcategory}`
      : data.category;
    lines.push(`Category: ${catLabel}`);
  }
  if (data.expense_date) lines.push(`Date: ${formatDate(data.expense_date)}`);
  if (data.note) lines.push(`Note: ${data.note}`);

  if (data.confidence === "low") {
    lines.push("", "❗ Low confidence — please double check, and use *undo* or *fix* if anything's wrong.");
  } else if (data.confidence === "medium") {
    lines.push("", "⚠️ Please double check — *undo* or *fix* if anything's off.");
  }

  if (data.validationWarning) {
    lines.push("", `⚠️ ${data.validationWarning}`);
  }

  return lines.join("\n");
}

export function replyReceiptExtractionFailed(): string {
  return "⚠️ Couldn't read that receipt clearly. Please try a clearer photo/PDF, or type the expense instead — e.g. *lunch 12.50*.";
}

type SavedExpense = {
  amount: number;
  description: string;
  category: string;
  subcategory: string;
  tags: string;
  confidence: string;
  expense_date: string;
};

type FailedExpense = {
  input: any;
  reason: string;
};

export function replyBatchInsertResult(saved: SavedExpense[], failed: FailedExpense[]): string {
  if (!saved.length) {
    if (!failed.length) return replyInsertError();
    return `❌ Couldn't save any expenses.\n${failed.map(f => `• ${f.reason}`).join("\n")}`;
  }

  if (saved.length === 1 && !failed.length) {
    return replyInsertSuccess(saved[0]);
  }

  const lines: string[] = [`✅ Detected ${saved.length} expense${saved.length > 1 ? "s" : ""}:`, ""];
  saved.forEach((e, i) => {
    lines.push(`${i + 1}. ${e.description} - RM${e.amount.toFixed(2)}`);
  });

  const total = saved.reduce((s, e) => s + e.amount, 0);
  lines.push("", `💰 Total: RM${total.toFixed(2)}`);

  if (failed.length) {
    lines.push("", `⚠️ ${failed.length} item${failed.length > 1 ? "s" : ""} skipped:`);
    failed.forEach(f => lines.push(`• ${f.reason}`));
  }

  return lines.join("\n");
}

export function replyUndoSuccess(amount: number, description: string): string {
  return `🗑️ Deleted: RM${amount.toFixed(2)} · ${description}`;
}

export function replyUndoError(): string {
  return "❌ Failed to undo. Please try again.";
}

export function replyNothingToUndo(): string {
  return "Nothing to undo — no expenses recorded yet.";
}

export function replyHelp(): string {
  return `*📖 Expense Bot Commands*

*Record an expense*
Just type, send a voice note, snap a receipt photo, or share a PDF e-receipt (English & Malay):
• nasi lemak 5
• RM50 minyak kereta semalam
• lunch 12.50, kopi 6, grab 18
_With a date: "nasi lemak 5 15/6" or "groceries 80 yesterday"_

*Summary*
• \`/summary\` — this month's full breakdown
• \`summary bulan lepas\` — last month
• \`summary bulan 3\` — specific month (March)

*Reports & Analysis (AI insights)*
• \`/report\` — this month's report + analysis
• \`/report last\` — last month's report
• \`/report 11\` or \`/report 2026-11\` — specific month
• \`/report year\` or \`/year\` — full-year report + analysis
• \`/report 2025\` — specific year

*Ask questions (natural language)*
• how much did I spend this month?
• berapa habis bulan lepas?
• berapa kali beli kopi this month?
• show my food expenses this month
• analyze my 2026 spending

*Quick commands*
• \`/budget\` — view your budget plan
• \`/undo\` — delete last expense
• \`/dashboard\` — open web dashboard
• \`/fix\` — edit expenses on the web
• \`/help\` — show this message`;
}

export function replyNoRecordsPeriod(month: string | null, year: string | null): string {
  return `No records found for ${formatPeriodLabel(month, year)}.`;
}

export function replyQueryError(): string {
  return "❌ Something went wrong processing your query. Please try again.";
}

export function formatSummary(
  period: string,
  summaryData: Record<string, { subcategory: string; total: number }[]>,
  grandTotal: number
): string {
  const lines: string[] = [`📊 *Summary — ${period}*`, ""];

  for (const [category, subcategories] of Object.entries(summaryData)) {
    const catTotal = subcategories.reduce((s, r) => s + r.total, 0);
    lines.push(`${categoryEmoji(category)} *${category}* — RM${catTotal.toFixed(2)}`);
    for (const row of subcategories) {
      lines.push(`  • ${row.subcategory}: RM${row.total.toFixed(2)}`);
    }
    lines.push("");
  }

  lines.push(`💰 *Total: RM${grandTotal.toFixed(2)}*`);
  return lines.join("\n").trim();
}

export function formatQueryRows(rows: any[]): string {
  if (!rows?.length) return "No records found for that query.";

  const lines: string[] = [`Found *${rows.length}* record${rows.length === 1 ? "" : "s"}:`, ""];
  for (const row of rows) {
    const amount = row.amount != null ? `RM${Number(row.amount).toFixed(2)}` : "";
    const parts  = [amount, row.description].filter(Boolean).join(" · ");
    const cat    = row.subcategory ? `${row.category} > ${row.subcategory}` : (row.category ?? "");
    const date   = row.expense_date ? formatDate(row.expense_date) : "";
    const meta   = [cat, date].filter(Boolean).join(" · ");
    lines.push(`• ${parts}`);
    if (meta) lines.push(`  ${meta}`);
  }
  return lines.join("\n");
}

export function categoryEmoji(_category: string): string {
  return "📌";
}

function formatDate(dateStr: string): string {
  const [y, m, d] = dateStr.split("-");
  return `${parseInt(d, 10)}/${parseInt(m, 10)}/${y}`;
}

function formatPeriodLabel(month: string | null, year: string | null): string {
  const monthNames = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const monthLabel = month ? monthNames[parseInt(month, 10) - 1] : null;
  return [monthLabel, year].filter(Boolean).join(" ") || "that period";
}
