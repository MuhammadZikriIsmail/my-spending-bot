# Wrangler CLI cheat sheet (no real secrets — set values via `wrangler secret put`)

## D1 queries & migration
wrangler d1 execute spending-db --remote --command "ALTER TABLE users ADD COLUMN telegram_id TEXT;"
wrangler d1 execute spending-db --remote --command "CREATE UNIQUE INDEX IF NOT EXISTS users_telegram_id_unique ON users (telegram_id);"
wrangler d1 execute spending-db --remote --command "CREATE TABLE IF NOT EXISTS processed_updates (update_id INTEGER PRIMARY KEY NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL);"
wrangler d1 execute spending-db --remote --command "UPDATE users SET telegram_id = '<YOUR_TELEGRAM_USER_ID>' WHERE phone_number = '<YOUR_EXISTING_PHONE>';"
wrangler d1 execute spending-db --remote --command "SELECT * FROM users;"
wrangler d1 execute spending-db --remote --command "SELECT * FROM expenses ORDER BY id DESC LIMIT 10;"
wrangler d1 execute spending-db --remote --command "SELECT * FROM ai_rules;"

## Worker secrets
wrangler secret put GEMINI_API_KEY
wrangler secret put TELEGRAM_BOT_TOKEN
wrangler secret put TELEGRAM_WEBHOOK_SECRET
wrangler secret put TELEGRAM_ALLOWED_USER_ID
wrangler secret put WEB_URL
wrangler secret list

## Deploy & logs
wrangler deploy
wrangler tail
