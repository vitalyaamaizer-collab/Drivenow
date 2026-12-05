/**
 * Resolve tenant-specific Telegram delivery settings without storing bot
 * credentials in business tables. Secrets are supplied only through Render
 * environment variables.
 */
export function isTelegramDeliverySuccessful(httpOk, payload) {
  return httpOk === true && payload?.ok === true;
}

export function getTenantTelegramConfig(tenantSlug, env = process.env) {
  const slug = String(tenantSlug || "").trim().toLowerCase();
  if (!slug) return null;

  const raw = String(env.TENANT_TELEGRAM_CONFIG || "").trim();
  if (raw) {
    let mapping;
    try {
      mapping = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) return null;
    if (Object.prototype.hasOwnProperty.call(mapping, slug)) {
      const entry = mapping[slug];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
      const botToken = typeof entry.botToken === "string" ? entry.botToken.trim() : "";
      const chatId = typeof entry.chatId === "string" ? entry.chatId.trim() : "";
      return botToken && chatId ? { botToken, chatId } : null;
    }
  }

  // Backward compatibility: legacy credentials are valid for TopAvto only.
  if (slug === "topavto") {
    const botToken = String(env.TELEGRAM_BOT_TOKEN || "").trim();
    const chatId = String(env.TELEGRAM_CHAT_ID || "").trim();
    return botToken && chatId ? { botToken, chatId } : null;
  }
  return null;
}
