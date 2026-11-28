import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { verifyTbankNotification } from "../src/tbank.js";

function signedPayload(terminalKey, password) {
  const payload = { TerminalKey: terminalKey, PaymentId: "123456", Status: "CONFIRMED", Success: true, Amount: 270000 };
  const values = Object.entries(payload)
    .filter(([key, value]) => key !== "Token" && value !== null && value !== undefined && typeof value !== "object")
    .map(([key, value]) => [key, String(value)]);
  values.push(["Password", password]);
  values.sort(([a], [b]) => a.localeCompare(b));
  payload.Token = crypto.createHash("sha256").update(values.map(([, value]) => value).join(""), "utf8").digest("hex");
  return payload;
}

test("T-Bank webhook signatures must belong to the configured terminal", () => {
  const previous = {
    terminal: process.env.TBANK_TERMINAL_KEY,
    password: process.env.TBANK_PASSWORD
  };
  process.env.TBANK_TERMINAL_KEY = "terminal-topavto-test";
  process.env.TBANK_PASSWORD = "test-password-only";
  try {
    assert.equal(verifyTbankNotification(signedPayload("terminal-topavto-test", "test-password-only")), true);
    assert.equal(verifyTbankNotification(signedPayload("another-terminal", "test-password-only")), false);
    const missingTerminal = signedPayload("terminal-topavto-test", "test-password-only");
    delete missingTerminal.TerminalKey;
    assert.equal(verifyTbankNotification(missingTerminal), false);
    const invalidSignature = signedPayload("terminal-topavto-test", "test-password-only");
    invalidSignature.Token = "0".repeat(64);
    assert.equal(verifyTbankNotification(invalidSignature), false);
  } finally {
    if (previous.terminal === undefined) delete process.env.TBANK_TERMINAL_KEY;
    else process.env.TBANK_TERMINAL_KEY = previous.terminal;
    if (previous.password === undefined) delete process.env.TBANK_PASSWORD;
    else process.env.TBANK_PASSWORD = previous.password;
  }
});
