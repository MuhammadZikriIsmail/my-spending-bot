// ─────────────────────────────────────────────────────────────────────────────
// validation.ts
//
// Sanity-checks an extracted receipt expense against the user's own recent
// spending before it's saved. This is the "AI validation layer" — cheap,
// rule-based, no extra LLM call — that catches the specific failure mode
// OCR/Vision extraction is prone to: a misread decimal point or stray digit
// producing a wildly wrong total (RM42.80 read as RM4,280, or similar).
//
// Receipts/PDFs save immediately (no confirmation step) — a flagged amount
// still gets saved, just with an extra "please double check" warning
// attached to the reply so the user knows to verify or use `undo`/`fix`.
// ─────────────────────────────────────────────────────────────────────────────

export type ValidationResult = {
  ok: boolean; // false = don't save at all, ask the user to retry
  warning: string | null; // non-null = saved, but flagged for the user to double check
};

const LARGE_AMOUNT_THRESHOLD = 10_000; // RM — flag regardless of history
const UNUSUAL_MULTIPLIER = 20; // flag if > 20x the user's recent average

export function validateExtractedExpense(
  extracted: { amount: number | null; merchant: string | null },
  recentAmounts: number[] // user's last ~30 days of expense amounts, for context
): ValidationResult {
  if (extracted.amount == null || extracted.amount <= 0) {
    return { ok: false, warning: "Couldn't read a valid amount from the image." };
  }

  if (extracted.amount > LARGE_AMOUNT_THRESHOLD) {
    return {
      ok: true,
      warning: `That's a large amount (RM${extracted.amount.toFixed(2)}) — please double check.`,
    };
  }

  if (recentAmounts.length >= 5) {
    const avg = recentAmounts.reduce((sum, a) => sum + a, 0) / recentAmounts.length;
    if (avg > 0 && extracted.amount > avg * UNUSUAL_MULTIPLIER) {
      return {
        ok: true,
        warning: `That's much higher than your usual spending (avg RM${avg.toFixed(2)}) — please double check.`,
      };
    }
  }

  return { ok: true, warning: null };
}
