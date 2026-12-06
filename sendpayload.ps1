curl.exe -X POST "https://my-spending-bot.<your-subdomain>.workers.dev/telegram" `
  -H "Content-Type: application/json" `
  -H "X-Telegram-Bot-Api-Secret-Token: $env:TELEGRAM_WEBHOOK_SECRET" `
  --data-binary "@payload.json"
