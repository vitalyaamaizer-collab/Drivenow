import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.TBANK_TERMINAL_KEY = "test-terminal";
process.env.TBANK_PASSWORD = "test-password";

const { tbankConfigured, verifyTbankNotification } = await import("../src/tbank.js");

function signNotification(payload) {
  const values = Object.entries(payload)
    .filter(([key, value]) => key !== "Token" && value !== null && value !== undefined && typeof value !== "object")
    .map(([key, value]) => [key, String(value)]);
  values.push(["Password", process.env.TBANK_PASSWORD]);
  values.sort(([a], [b]) => a.localeCompare(b));
  return crypto.createHash("sha256").update(values.map(([, value]) => value).join(""), "utf8").digest("hex");
}

function notification(overrides = {}) {
  const payload = {
    PaymentId: "123456",
    OrderId: "DN-42-7",
    Amount: 125000,
    Success: true,
    Status: "CONFIRMED",
    Data: { ignored: "nested values are not part of the token" },
    ...overrides
  };
  payload.Token = signNotification(payload);
  return payload;
}

test("T-Bank credentials are required for notification verification", () => {
  assert.equal(tbankConfigured(), true);
  const terminalKey = process.env.TBANK_TERMINAL_KEY;
  const password = process.env.TBANK_PASSWORD;
  delete process.env.TBANK_TERMINAL_KEY;
  delete process.env.TBANK_PASSWORD;
  assert.equal(tbankConfigured(), false);
  assert.equal(verifyTbankNotification(notification()), false);
  process.env.TBANK_TERMINAL_KEY = terminalKey;
  process.env.TBANK_PASSWORD = password;
});

test("accepts a correctly signed notification", () => {
  assert.equal(verifyTbankNotification(notification()), true);
});

test("rejects a notification when a signed amount is changed", () => {
  const payload = notification();
  payload.Amount += 100;
  assert.equal(verifyTbankNotification(payload), false);
});

test("rejects missing, malformed, and incorrect tokens", () => {
  const missing = notification();
  delete missing.Token;
  assert.equal(verifyTbankNotification(missing), false);

  const malformed = notification();
  malformed.Token = "not-a-token";
  assert.equal(verifyTbankNotification(malformed), false);

  const incorrect = notification();
  incorrect.Token = "0".repeat(64);
  assert.equal(verifyTbankNotification(incorrect), false);
});
