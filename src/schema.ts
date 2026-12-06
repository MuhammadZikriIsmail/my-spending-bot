import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// ── users ────────────────────────────────────────────────────────────────────

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  phone_number: text("phone_number").notNull().unique(),
  // telegram_id: numeric Telegram user ID stored as string, linked to the
  // existing user row so past expenses, ai_rules, and WEB_URL links keep working.
  telegram_id: text("telegram_id").unique(),
  created_at: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export type User    = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

// ── expenses ─────────────────────────────────────────────────────────────────

export const expenses = sqliteTable("expenses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  user_id: integer("user_id")
    .notNull()
    .references(() => users.id),
  amount: real("amount").notNull(),
  category: text("category").notNull(),
  subcategory: text("subcategory"),
  description: text("description"),
  // tags: comma-separated lowercase string, e.g. "mamak,lunch,nasi goreng"
  tags: text("tags").notNull().default(""),
  // expense_date: "YYYY-MM-DD"
  expense_date: text("expense_date")
    .notNull()
    .default(sql`(date('now'))`),
  created_at: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export type Expense    = typeof expenses.$inferSelect;
export type NewExpense = typeof expenses.$inferInsert;

// ── ai_rules ─────────────────────────────────────────────────────────────────

export const aiRules = sqliteTable("ai_rules", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  user_id: integer("user_id")
    .notNull()
    .references(() => users.id),
  // rule_name: e.g. "budget", "personality"
  rule_name: text("rule_name").notNull(),
  // value: free-text or JSON blob — callers parse as needed
  value: text("value").notNull(),
  created_at: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updated_at: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export type AiRule    = typeof aiRules.$inferSelect;
export type NewAiRule = typeof aiRules.$inferInsert;

// ── processed_updates ────────────────────────────────────────────────────────
// Deduplicates retried Telegram webhook deliveries across stateless Worker isolates.

export const processedUpdates = sqliteTable("processed_updates", {
  update_id: integer("update_id").primaryKey(),
  created_at: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export type ProcessedUpdate = typeof processedUpdates.$inferSelect;
