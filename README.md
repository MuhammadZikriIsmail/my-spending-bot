# Telegram Expense Tracker Bot

A personal expense tracker that lives inside **Telegram**. Send it a text, a voice note, a receipt photo, or a PDF e-receipt — it figures out what you spent, saves it to Cloudflare D1, and replies with a confirmation. No app to open, no forms to fill in, and no SIM/phone-number expiry.

Built on **Cloudflare Workers** + **Gemini Interactions API (`v1`)**, it understands natural English and Malay (`"nasi lemak 5 semalam"`, `"bayar 25.50 grab"`, `"berapa habis bulan lepas?"`) and supports a per-user AI personality skin without touching the underlying data.

## How it works

```
Telegram message (mobile / desktop)
      │
      ▼
 worker.ts  (Hono webhook POST /telegram — verifies secret, allowlist, update dedup)
      │
      ├── slash cmd ───────────────────────────► tools.ts (instant, no LLM call)
      ├── text      ───────────────────────────► ai.ts (gemini-4-hydrogen tool-calling loop)
      ├── voice     ── audio.ts (gemini-4-hydrogen inline audio) ──► ai.ts
      └── photo/PDF ── receipt.ts (gemini-4-hydrogen JSON schema) ─► validation.ts ─► DB
```

Every reply passes through `personality.ts` (`gemini-3.5-flash-lite`) before being sent, so your chosen persona is applied consistently regardless of how the expense was entered.

## Stack

- **Runtime**: Cloudflare Workers (single worker, Hono router, zero runtime AI SDK deps)
- **Database**: Cloudflare D1 (`spending-db`) via Drizzle ORM
- **AI**: Google Gemini Interactions API (`POST https://generativelanguage.googleapis.com/v1/interactions`, `store: false`)
  - `gemini-4-hydrogen` — tool-calling agent loop, native voice note transcription, native image & PDF receipt extraction with JSON schema
  - `gemini-3.5-flash-lite` — fast per-user personality rewrite
- **Messaging**: Telegram Bot API

## Data model (`src/schema.ts`)

- **`users`** — `id`, `phone_number` (unique — kept for existing `WEB_URL` dashboard links), `telegram_id` (unique, nullable — links your Telegram account to your existing user row)
- **`expenses`** — `amount`, `category`, `subcategory`, `description`, `tags`, `expense_date` (`YYYY-MM-DD`)
- **`ai_rules`** — per-user JSON/text blobs keyed by `rule_name` (`budget`, `personality`)
- **`processed_updates`** — `update_id` primary key for atomic Telegram webhook deduplication

## File reference

| File | Responsibility |
|---|---|
| `src/worker.ts` | Hono webhook entrypoint (`GET /`, `POST /telegram`) — auth, allowlist, dedup, routing |
| `src/telegram.ts` | Telegram Bot API adapter (typing indicator, safe HTML formatting, file downloads) |
| `src/gemini.ts` | Lightweight `fetch`-based Gemini Interactions `v1` client + response extractors |
| `src/ai.ts` | Tool-calling agent loop (`gemini-4-hydrogen`) with Malaysia date/rollover context |
| `src/tools.ts` | Gemini function tool declarations + handlers (insert, query, undo, budget, help, links) |
| `src/tools-db.ts` | Drizzle D1 reads/writes, Malaysia date parsing (`YYYY-MM-DD` & `dd/mm`), user linking |
| `src/audio.ts` | Downloads Telegram voice/audio notes and transcribes via Gemini inline audio |
| `src/receipt.ts` | Unified photo + PDF receipt extraction via Gemini multimodal + JSON schema |
| `src/validation.ts` | Rule-based anomaly check on extracted receipt amounts before saving |
| `src/personality.ts` | Per-user persona rewrite (`gemini-3.5-flash-lite`, fails open) |
| `src/replies.ts` | User-facing message templates and summary/list formatters |
| `src/schema.ts` | Drizzle ORM schema (`users`, `expenses`, `ai_rules`, `processed_updates`) |

## Setup & Deployment

### 1. Create your Telegram bot & get your user ID
1. Message `@BotFather` in Telegram → `/newbot` → copy the **Bot Token**.
2. Message `@userinfobot` (or `@raw_data_bot`) → copy your numeric **Telegram User ID**.
3. Generate a random webhook secret string (e.g. `openssl rand -hex 24`).

### 2. Get a Gemini API key
Create an API key in [Google AI Studio](https://aistudio.google.com/apikey) (recommended: link your Google AI Pro monthly Cloud credits on the Paid Tier so your receipts stay private).

### 3. Apply the D1 migration & link your existing account
```bash
wrangler d1 execute spending-db --remote --file=drizzle/0001_telegram_and_dedup.sql
wrangler d1 execute spending-db --remote --command "UPDATE users SET telegram_id = '<YOUR_TELEGRAM_USER_ID>' WHERE phone_number = '<YOUR_EXISTING_PHONE>';"
```

### 4. Set Worker secrets & deploy
```bash
wrangler secret put GEMINI_API_KEY
wrangler secret put TELEGRAM_BOT_TOKEN
wrangler secret put TELEGRAM_WEBHOOK_SECRET
wrangler secret put TELEGRAM_ALLOWED_USER_ID
wrangler secret put WEB_URL
wrangler deploy
```

### 5. Register the Telegram webhook
```bash
curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<YOUR_WORKER_DOMAIN>/telegram",
    "secret_token": "<TELEGRAM_WEBHOOK_SECRET>"
  }'
```

### 6. Automatic deploys via GitHub Actions
`.github/workflows/deploy.yml` runs `npm run typecheck` and `npm test` on every PR and push to `main`, and automatically deploys to Cloudflare Workers on pushes to `main` (or manual `workflow_dispatch`).

Add these two repository secrets in GitHub (**Settings → Secrets and variables → Actions**):
- `CLOUDFLARE_API_TOKEN` — API token created with the **Edit Cloudflare Workers** template
- `CLOUDFLARE_ACCOUNT_ID` — your Cloudflare Account ID (visible in the right sidebar of the Workers & Pages dashboard)

