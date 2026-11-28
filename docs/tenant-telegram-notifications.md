# Tenant-specific Telegram notifications

The application can route operations alerts to a different Telegram bot and chat for each tenant. Credentials are read from Render environment variables and are not written to SQLite or tenant business records.

Set the Render environment variable `TENANT_TELEGRAM_CONFIG` to a JSON object keyed by the exact tenant slug:

```json
{
  "topavto": {
    "botToken": "<TOPAVTO_BOT_TOKEN>",
    "chatId": "<TOPAVTO_CHAT_ID>"
  },
  "another-rental": {
    "botToken": "<ANOTHER_RENTAL_BOT_TOKEN>",
    "chatId": "<ANOTHER_RENTAL_CHAT_ID>"
  }
}
```

Each tenant entry must contain non-empty string values for both `botToken` and `chatId`. If an entry is present but malformed or incomplete, delivery for that tenant fails closed; the application does not fall back to another tenant's credentials.

For backward compatibility, `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` remain available for the `topavto` tenant only when no explicit `topavto` entry exists in `TENANT_TELEGRAM_CONFIG`. They are never used for other tenant slugs.

After configuring credentials, verify delivery to each tenant's intended Telegram chat before enabling that tenant for real traffic. The second-tenant readiness gate remains closed until the broader isolation audit is complete.
