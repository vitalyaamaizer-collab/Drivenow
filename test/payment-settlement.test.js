import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

test("payment settlement is tenant-scoped and idempotent under webhook/poll races", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE payments(id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, status TEXT NOT NULL, paid_at TEXT);
      INSERT INTO payments(id,tenant_id,status) VALUES(10,1,'pending'),(20,2,'pending');
    `);
    let loyaltyAwards = 0;
    let notifications = 0;
    const settle = (paymentId, tenantId) => {
      const result = db.prepare("UPDATE payments SET status='paid',paid_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=? AND status='pending'").run(paymentId,tenantId);
      if (result.changes) {
        loyaltyAwards++;
        notifications++;
      }
      return result.changes === 1;
    };

    assert.equal(settle(10,1),true);
    assert.equal(settle(10,1),false); // second callback after the first path already settled
    assert.equal(settle(20,1),false); // tenant 1 cannot settle tenant 2's payment
    assert.equal(loyaltyAwards,1);
    assert.equal(notifications,1);
    assert.equal(db.prepare("SELECT status FROM payments WHERE id=20 AND tenant_id=2").get().status,"pending");
  } finally {
    db.close();
  }
});
