import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { matchesTbankPaymentNotification, findTbankPayment } from "../src/tbank.js";

const payment = {
  provider: "tbank",
  provider_session_id: "pay-9001",
  provider_order_id: "DN-42-9001",
  amount: 2700,
  currency: "RUB"
};
const notification = {
  PaymentId: "pay-9001",
  OrderId: "DN-42-9001",
  Amount: 270000
};

test("T-Bank callback must match provider payment ID, merchant order ID, amount and currency", () => {
  assert.equal(matchesTbankPaymentNotification(notification, payment), true);
  assert.equal(matchesTbankPaymentNotification({ ...notification, PaymentId: "other-payment" }, payment), false);
  assert.equal(matchesTbankPaymentNotification({ ...notification, OrderId: "DN-42-9999" }, payment), false);
  assert.equal(matchesTbankPaymentNotification({ ...notification, Amount: 270001 }, payment), false);
  assert.equal(matchesTbankPaymentNotification(notification, { ...payment, currency: "USD" }), false);
  assert.equal(matchesTbankPaymentNotification(notification, { ...payment, provider: "manual" }), false);
  assert.equal(matchesTbankPaymentNotification({ ...notification, OrderId: undefined }, payment), false);
  assert.equal(matchesTbankPaymentNotification(null, payment), false);
  assert.equal(matchesTbankPaymentNotification(notification, null), false);
});

test("replayed T-Bank callbacks cannot apply the same payment transition twice", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE payments(id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, status TEXT NOT NULL);
      INSERT INTO payments(id,tenant_id,status) VALUES(1,10,'pending'),(2,20,'pending');
    `);
    const update = db.prepare("UPDATE payments SET status='paid' WHERE id=? AND tenant_id=? AND status='pending'");
    assert.equal(update.run(1, 10).changes, 1);
    assert.equal(update.run(1, 10).changes, 0);
    assert.equal(db.prepare("SELECT status FROM payments WHERE id=2 AND tenant_id=20").get().status, "pending");
    assert.equal(update.run(2, 10).changes, 0);
    assert.equal(db.prepare("SELECT status FROM payments WHERE id=2 AND tenant_id=20").get().status, "pending");
  } finally {
    db.close();
  }
});


test("T-Bank lookup uses both provider IDs and returns only the matching tenant payment", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE tenants(id INTEGER PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE bookings(id INTEGER, tenant_id INTEGER, PRIMARY KEY(id, tenant_id));
      CREATE TABLE payments(
        id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, booking_id INTEGER NOT NULL,
        provider TEXT NOT NULL, provider_session_id TEXT, provider_order_id TEXT,
        amount INTEGER NOT NULL, currency TEXT NOT NULL, status TEXT NOT NULL
      );
      INSERT INTO tenants VALUES(10,'active'),(20,'active'),(30,'suspended');
      INSERT INTO bookings VALUES(42,10),(42,20),(42,30);
      INSERT INTO payments VALUES
        (1,10,42,'tbank','shared-payment-id','ORDER-TENANT-10',2700,'RUB','pending'),
        (2,20,42,'tbank','shared-payment-id','ORDER-TENANT-20',3500,'RUB','pending'),
        (3,30,42,'tbank','shared-payment-id','ORDER-TENANT-30',1800,'RUB','pending');
    `);
    assert.equal(findTbankPayment(db, { PaymentId: "shared-payment-id", OrderId: "ORDER-TENANT-20" }).tenant_id, 20);
    assert.equal(findTbankPayment(db, { PaymentId: "shared-payment-id", OrderId: "ORDER-TENANT-10" }).tenant_id, 10);
    assert.equal(findTbankPayment(db, { PaymentId: "shared-payment-id", OrderId: "ORDER-TENANT-30" }), null);
    assert.equal(findTbankPayment(db, { PaymentId: "shared-payment-id", OrderId: "wrong-order" }), null);
    assert.equal(findTbankPayment(db, { PaymentId: "shared-payment-id" }), null);
  } finally {
    db.close();
  }
});
