import crypto from "node:crypto";

const terminalKey = () => process.env.TBANK_TERMINAL_KEY || "";
const password = () => process.env.TBANK_PASSWORD || "";
const baseUrl = () => process.env.TBANK_API_URL || (
  process.env.TBANK_MODE === "production"
    ? "https://securepay.tinkoff.ru"
    : "https://rest-api-test.tinkoff.ru"
);

function tokenFor(payload) {
  const values = Object.entries(payload)
    .filter(([key, value]) => key !== "Token" && value !== null && value !== undefined && typeof value !== "object")
    .map(([key, value]) => [key, String(value)]);
  values.push(["Password", password()]);
  values.sort(([a], [b]) => a.localeCompare(b));
  return crypto.createHash("sha256").update(values.map(([, value]) => value).join(""), "utf8").digest("hex");
}

export function tbankConfigured() {
  return Boolean(terminalKey() && password());
}

export function verifyTbankNotification(payload) {
  if (!tbankConfigured() || payload?.TerminalKey !== terminalKey() || typeof payload?.Token !== "string" || !/^[a-f0-9]{64}$/i.test(payload.Token)) return false;
  const expected = tokenFor(payload);
  const actualBuffer = Buffer.from(payload.Token, "hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

async function callApi(method, payload) {
  if (!tbankConfigured()) throw new Error("T-Bank credentials are not configured");
  const request = { ...payload, TerminalKey: terminalKey() };
  request.Token = tokenFor(request);
  const response = await fetch(baseUrl() + "/v2/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(15000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("T-Bank API HTTP " + response.status);
  return data;
}

export function tbankInit(payload) {
  return callApi("Init", payload);
}

export function tbankGetState(paymentId) {
  return callApi("GetState", { PaymentId: String(paymentId) });
}


/**
 * Bind a verified provider callback to the exact tenant-owned payment row.
 * The signature proves the callback came from the configured terminal; these
 * checks additionally prevent a valid callback for another order/payment from
 * being applied to a locally selected payment.
 */
export function matchesTbankPaymentNotification(payload, payment) {
  if (!payload || !payment) return false;
  const paymentId = String(payload.PaymentId ?? "");
  const orderId = String(payload.OrderId ?? "");
  const amount = Number(payload.Amount);
  return Boolean(
    paymentId &&
    orderId &&
    payment.provider === "tbank" &&
    String(payment.provider_session_id ?? "") === paymentId &&
    String(payment.provider_order_id ?? "") === orderId &&
    Number.isSafeInteger(amount) &&
    amount > 0 &&
    amount === Number(payment.amount) * 100 &&
    String(payment.currency ?? "").toUpperCase() === "RUB"
  );
}


export function findTbankPayment(db, payload) {
  const paymentId = String(payload?.PaymentId ?? "");
  const orderId = String(payload?.OrderId ?? "");
  if (!paymentId || !orderId) return null;
  const sql = "SELECT p.* FROM payments p JOIN bookings b ON b.id=p.booking_id AND b.tenant_id=p.tenant_id JOIN tenants t ON t.id=p.tenant_id WHERE p.provider='tbank' AND p.provider_session_id=? AND p.provider_order_id=? AND t.status IN ('active','trial') LIMIT 1";
  return db.prepare(sql).get(paymentId, orderId) || null;
}
