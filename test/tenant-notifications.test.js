import test from "node:test";
import assert from "node:assert/strict";
import { getTenantTelegramConfig, isTelegramDeliverySuccessful } from "../src/tenant-notifications.js";

test("tenant Telegram settings are selected by tenant slug", () => {
  const env = {
    TENANT_TELEGRAM_CONFIG: JSON.stringify({
      topavto: { botToken: "top-token", chatId: "top-chat" },
      rental_two: { botToken: "other-token", chatId: "other-chat" }
    }),
    TELEGRAM_BOT_TOKEN: "legacy-token",
    TELEGRAM_CHAT_ID: "legacy-chat"
  };
  assert.deepEqual(getTenantTelegramConfig("topavto", env), {
    botToken: "top-token", chatId: "top-chat"
  });
  assert.deepEqual(getTenantTelegramConfig("rental_two", env), {
    botToken: "other-token", chatId: "other-chat"
  });
});

test("legacy Telegram credentials are restricted to TopAvto", () => {
  const env = { TELEGRAM_BOT_TOKEN: "legacy-token", TELEGRAM_CHAT_ID: "legacy-chat" };
  assert.deepEqual(getTenantTelegramConfig("topavto", env), {
    botToken: "legacy-token", chatId: "legacy-chat"
  });
  assert.equal(getTenantTelegramConfig("rental_two", env), null);
});

test("missing, malformed and incomplete tenant settings fail closed", () => {
  assert.equal(getTenantTelegramConfig("", {}), null);
  assert.equal(getTenantTelegramConfig("rental_two", {}), null);
  assert.equal(getTenantTelegramConfig("rental_two", { TENANT_TELEGRAM_CONFIG: "{" }), null);
  assert.equal(getTenantTelegramConfig("rental_two", {
    TENANT_TELEGRAM_CONFIG: JSON.stringify({ rental_two: { botToken: "token-only" } })
  }), null);
  // An explicit but invalid tenant entry must not fall back to shared legacy secrets.
  assert.equal(getTenantTelegramConfig("topavto", {
    TENANT_TELEGRAM_CONFIG: JSON.stringify({ topavto: {} }),
    TELEGRAM_BOT_TOKEN: "legacy-token",
    TELEGRAM_CHAT_ID: "legacy-chat"
  }), null);
});


test("Telegram delivery requires both HTTP success and Telegram ok=true", () => {
  assert.equal(isTelegramDeliverySuccessful(true, { ok: true, result: { message_id: 1 } }), true);
  assert.equal(isTelegramDeliverySuccessful(true, { ok: false, description: "chat not found" }), false);
  assert.equal(isTelegramDeliverySuccessful(false, { ok: true }), false);
  assert.equal(isTelegramDeliverySuccessful(true, null), false);
  assert.equal(isTelegramDeliverySuccessful(true, {}), false);
});
