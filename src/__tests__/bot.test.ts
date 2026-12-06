import { describe, expect, it } from "vitest";
import { getMalaysiaDateContext, parseExpenseDate } from "../tools-db";
import { validateExtractedExpense } from "../validation";
import { formatTextAsTelegramHtml } from "../telegram";
import { extractFunctionCalls, extractOutputText } from "../gemini";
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
