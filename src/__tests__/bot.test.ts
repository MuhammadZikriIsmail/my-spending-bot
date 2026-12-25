import { afterEach, describe, expect, it, vi } from "vitest";
import { getMalaysiaDateContext, parseExpenseDate } from "../tools-db";
import { validateExtractedExpense } from "../validation";
import { formatTextAsTelegramHtml, splitTelegramMessage } from "../telegram";
import {
  createInteraction,
  extractFunctionCalls,
  extractOutputText,
  GEMINI_AGENT_MODEL,
  GEMINI_FALLBACK_MODEL,
  sanitizeRequestForModel,
} from "../gemini";
import {
  formatMonthlyReportHeader,
  formatYearlyReportHeader,
  parseReportArgs,
} from "../report";
import { app, type Env } from "../worker";

describe("getMalaysiaDateContext", () => {
  it("handles January rollover to December of the previous year", () => {
    // 2026-01-10T02:00:00Z is 2026-01-10 10:00 in Asia/Kuala_Lumpur
    const ctx = getMalaysiaDateContext(new Date("2026-01-10T02:00:00Z"));
    expect(ctx.today).toBe("2026-01-10");
    expect(ctx.month).toBe(1);
    expect(ctx.year).toBe(2026);
    expect(ctx.previousMonth).toBe(12);
    expect(ctx.previousMonthYear).toBe(2025);
  });

  it("handles normal months and UTC+8 date boundary", () => {
    // 2026-06-14T17:30:00Z is 2026-06-15 01:30 in Asia/Kuala_Lumpur
    const ctx = getMalaysiaDateContext(new Date("2026-06-14T17:30:00Z"));
    expect(ctx.today).toBe("2026-06-15");
    expect(ctx.hour).toBe(1);
    expect(ctx.previousMonth).toBe(5);
    expect(ctx.previousMonthYear).toBe(2026);
  });
});

describe("parseExpenseDate", () => {
  const ref = new Date("2026-06-15T04:00:00Z");

  it("defaults to Malaysia today when null", () => {
    expect(parseExpenseDate(null, ref)).toEqual({ date: "2026-06-15", error: null });
  });

  it("parses ISO YYYY-MM-DD dates", () => {
    expect(parseExpenseDate("2026-06-14", ref)).toEqual({ date: "2026-06-14", error: null });
  });

  it("parses legacy dd/mm and dd/mm/yyyy dates", () => {
    expect(parseExpenseDate("5/3", ref)).toEqual({ date: "2026-03-05", error: null });
    expect(parseExpenseDate("20/1/2025", ref)).toEqual({ date: "2025-01-20", error: null });
  });

  it("rejects impossible calendar dates", () => {
    const res = parseExpenseDate("2026-02-30", ref);
    expect(res.error).toContain("not a valid calendar date");
  });
});

describe("validateExtractedExpense", () => {
  it("rejects missing or non-positive amounts", () => {
    expect(validateExtractedExpense({ amount: null, merchant: "Cafe" }, []).ok).toBe(false);
    expect(validateExtractedExpense({ amount: 0, merchant: "Cafe" }, []).ok).toBe(false);
  });

  it("flags amounts above RM10,000", () => {
    const res = validateExtractedExpense({ amount: 12500, merchant: "Store" }, []);
    expect(res.ok).toBe(true);
    expect(res.warning).toContain("large amount");
  });

  it("flags amounts above 20x recent average", () => {
    const res = validateExtractedExpense(
      { amount: 500, merchant: "Mamak" },
      [10, 12, 8, 15, 5] // avg = 10, 20x = 200
    );
    expect(res.ok).toBe(true);
    expect(res.warning).toContain("much higher than your usual spending");
  });

  it("passes normal amounts cleanly", () => {
    expect(validateExtractedExpense({ amount: 25.5, merchant: "Grab" }, [10, 20, 15, 18, 22])).toEqual({
      ok: true,
      warning: null,
    });
  });
});

describe("formatTextAsTelegramHtml", () => {
  it("escapes HTML entities and converts bold, italic, and code spans safely", () => {
    const input =
      "✅ Saved! *RM15.00* · A&B <Cafe>\n_With a date_\nUse `/undo` or visit https://my-spending-web.pages.dev/my_user_id/dashboard";
    const html = formatTextAsTelegramHtml(input);
    expect(html).toContain("<b>RM15.00</b>");
    expect(html).toContain("A&amp;B &lt;Cafe&gt;");
    expect(html).toContain("<i>With a date</i>");
    expect(html).toContain("<code>/undo</code>");
    expect(html).toContain("https://my-spending-web.pages.dev/my_user_id/dashboard");
    expect(html).not.toContain("<i>user</i>");
  });
});

describe("Gemini response extractors", () => {
  it("extracts trailing model_output text and function calls", () => {
    const text = extractOutputText({
      id: "int_1",
      status: "completed",
      steps: [
        { type: "thought", summary: "thinking..." },
        { type: "model_output", content: [{ type: "text", text: "Hello " }, { type: "text", text: "world" }] },
      ],
    });
    expect(text).toBe("Hello world");

    const calls = extractFunctionCalls({
      id: "int_2",
      status: "requires_action",
      steps: [
        { type: "function_call", id: "call_1", name: "get_budget", arguments: {} },
      ],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].name).toBe("get_budget");
  });
});

describe("Gemini client sanitization & fallback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("upgrades thinking_level minimal to low and strips temperature for Gemini 4 models", () => {
    const sanitized = sanitizeRequestForModel({
      model: "gemini-4-hydrogen",
      input: "hi",
      generation_config: { thinking_level: "minimal", temperature: 0, max_output_tokens: 2048 },
    });
    expect(sanitized.generation_config).toEqual({ thinking_level: "low", max_output_tokens: 2048 });
  });

  it("preserves minimal thinking_level for gemini-3.5-flash-lite", () => {
    const req = {
      model: GEMINI_AGENT_MODEL,
      input: "hi",
      generation_config: { thinking_level: "minimal" as const, max_output_tokens: 1024 },
    };
    expect(sanitizeRequestForModel(req)).toEqual(req);
  });

  it("falls back to GEMINI_FALLBACK_MODEL on timeout/network failure with sanitized config", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("The operation was aborted due to timeout"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "int_fallback",
            status: "completed",
            steps: [{ type: "model_output", content: [{ type: "text", text: "Hi there!" }] }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    const res = await createInteraction(
      {
        model: GEMINI_AGENT_MODEL,
        input: "hi",
        generation_config: { thinking_level: "minimal", max_output_tokens: 1024 },
      },
      "test-key",
      { timeoutMs: 5_000 }
    );

    expect(extractOutputText(res)).toBe("Hi there!");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(secondBody.model).toBe(GEMINI_FALLBACK_MODEL);
    expect(secondBody.generation_config.thinking_level).toBe("low");
  });
});

describe("Telegram webhook guards", () => {
  const mockEnv: Env = {
    DB: {} as D1Database,
    GEMINI_API_KEY: "test-gemini-key",
    TELEGRAM_BOT_TOKEN: "test-bot-token",
    TELEGRAM_WEBHOOK_SECRET: "super-secret-token",
    TELEGRAM_ALLOWED_USER_ID: "123456789",
    WEB_URL: "https://example.pages.dev",
  };

  it("responds 200 OK on GET /", async () => {
    const res = await app.fetch(new Request("https://worker.test/"), mockEnv);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");
  });

  it("returns 401 when webhook secret header is missing or wrong", async () => {
    const res = await app.fetch(
      new Request("https://worker.test/telegram", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "wrong" },
        body: JSON.stringify({ update_id: 1 }),
      }),
      mockEnv
    );
    expect(res.status).toBe(401);
  });

  it("returns 400 on invalid JSON body", async () => {
    const res = await app.fetch(
      new Request("https://worker.test/telegram", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "super-secret-token",
        },
        body: "{bad json",
      }),
      mockEnv
    );
    expect(res.status).toBe(400);
  });

  it("silently ignores unauthorized Telegram users with 200 OK", async () => {
    const res = await app.fetch(
      new Request("https://worker.test/telegram", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "super-secret-token",
        },
        body: JSON.stringify({
          update_id: 100,
          message: {
            message_id: 1,
            from: { id: 999999999 },
            chat: { id: 999999999, type: "private" },
            date: 1700000000,
            text: "RM20 lunch",
          },
        }),
      }),
      mockEnv
    );
    expect(res.status).toBe(200);
  });
});

describe("Telegram formatting extras & splitting", () => {
  it("converts **double-asterisk bold** safely", () => {
    expect(formatTextAsTelegramHtml("• **Top Drivers:** Food & Grab")).toBe(
      "• <b>Top Drivers:</b> Food &amp; Grab"
    );
  });

  it("splits long messages along paragraph boundaries under maxLength", () => {
    const longText = ["Paragraph one".repeat(10), "Paragraph two".repeat(10), "Paragraph three".repeat(10)].join("\n\n");
    const chunks = splitTelegramMessage(longText, 160);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(160);
    }
    expect(chunks.join("\n\n")).toBe(longText);
  });
});

describe("Spending reports (monthly & yearly)", () => {
  const janRef = new Date("2026-01-10T04:00:00Z"); // 2026-01-10 MYT
  const decRef = new Date("2026-12-25T04:00:00Z"); // 2026-12-25 MYT

  it("parses /report slash arguments for monthly and yearly targets", () => {
    expect(parseReportArgs("", decRef)).toEqual({ scope: "month", month: 12, year: 2026 });
    expect(parseReportArgs("last", janRef)).toEqual({ scope: "month", month: 12, year: 2025 });
    expect(parseReportArgs("lepas", decRef)).toEqual({ scope: "month", month: 11, year: 2026 });
    expect(parseReportArgs("year", decRef)).toEqual({ scope: "year", year: 2026 });
    expect(parseReportArgs("tahun lepas", decRef)).toEqual({ scope: "year", year: 2025 });
    expect(parseReportArgs("2025", decRef)).toEqual({ scope: "year", year: 2025 });
    expect(parseReportArgs("11", decRef)).toEqual({ scope: "month", month: 11, year: 2026 });
    expect(parseReportArgs("2026-03", decRef)).toEqual({ scope: "month", month: 3, year: 2026 });
    expect(parseReportArgs("05/2025", decRef)).toEqual({ scope: "month", month: 5, year: 2025 });
    expect(parseReportArgs("mac 2025", decRef)).toEqual({ scope: "month", month: 3, year: 2025 });
  });

  it("formats monthly report with MoM delta, budget progress, and top expenses", () => {
    const header = formatMonthlyReportHeader(
      {
        month: 12,
        year: 2026,
        previousMonth: 11,
        previousMonthYear: 2026,
        totalAmount: 1500,
        transactionCount: 25,
        activeDays: 15,
        previousMonthTotal: 1200,
        categories: [
          { category: "Food", subcategory: "Lunch", total: 900 },
          { category: "Transport", subcategory: "Grab", total: 600 },
        ],
        topExpenses: [
          { amount: 350, category: "Food", subcategory: "Groceries", description: "Jaya Grocer", expense_date: "2026-12-12" },
        ],
        weeklyTotals: [{ week: 1, total: 500, count: 10 }, { week: 2, total: 1000, count: 15 }],
        budgetJson: JSON.stringify({
          total: 2000,
          Food: { total: 800, items: { Lunch: 800 } },
          Transport: { total: 600, items: { Grab: 600 } },
        }),
      },
      decRef
    );

    expect(header).toContain("Monthly Spending Report — Dec 2026");
    expect(header).toContain("RM1,500.00");
    expect(header).toContain("+25.0%");
    expect(header).toContain("75% · RM500.00 left");
    expect(header).toContain("113% of RM800.00");
    expect(header).toContain("Jaya Grocer");
  });

  it("formats yearly report with monthly breakdown, highs/lows, and top categories", () => {
    const header = formatYearlyReportHeader({
      year: 2026,
      totalAmount: 12000,
      transactionCount: 180,
      monthlyTotals: [
        { month: 1, total: 3000, count: 45 },
        { month: 2, total: 2000, count: 35 },
        { month: 12, total: 7000, count: 100 },
      ],
      categories: [
        { category: "Food", subcategory: "Dining", total: 7200 },
        { category: "Travel", subcategory: "Flights", total: 4800 },
      ],
      topExpenses: [
        { amount: 2400, category: "Travel", subcategory: "Flights", description: "KL-Tokyo Flight", expense_date: "2026-12-01" },
      ],
      budgetJson: JSON.stringify({ total: 3500 }),
    });

    expect(header).toContain("Annual Spending Report — 2026");
    expect(header).toContain("RM12,000.00");
    expect(header).toContain("Highest month:* Dec");
    expect(header).toContain("Lowest month:* Feb");
    expect(header).toContain("KL-Tokyo Flight");
  });
});

