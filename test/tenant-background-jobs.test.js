import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverSource = fs.readFileSync(path.join(here, "../src/server.js"), "utf8");

function makeDb() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE tenants (
      id INTEGER PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE tenant_memberships (
      tenant_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      PRIMARY KEY (tenant_id, user_id)
    );
    CREATE TABLE cars (
      id INTEGER PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      name TEXT NOT NULL
    );
    CREATE TABLE bookings (
      id INTEGER PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      car_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      review_status TEXT NOT NULL DEFAULT 'approved',
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE booking_reminders (
      id INTEGER PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      booking_id INTEGER NOT NULL,
      reminder_type TEXT NOT NULL,
      target_date TEXT NOT NULL,
      UNIQUE (tenant_id, booking_id, reminder_type, target_date)
    );
    CREATE TABLE notifications (
      id INTEGER PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL
    );
    CREATE TABLE booking_status_history (
      id INTEGER PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      booking_id INTEGER NOT NULL,
      from_status TEXT NOT NULL,
      to_status TEXT NOT NULL,
      reason TEXT NOT NULL,
      actor_role TEXT NOT NULL
    );
    INSERT INTO tenants VALUES
      (1, 'topavto', 'TopAvto', 'active'),
      (2, 'rental-two', 'Rental Two', 'active');
    INSERT INTO users VALUES (11, 'Customer A'), (22, 'Customer B');
    INSERT INTO tenant_memberships VALUES
      (1, 11, 'active'), (2, 22, 'active');
    INSERT INTO cars VALUES
      (101, 1, 'Car A'), (202, 2, 'Car B');
    INSERT INTO bookings VALUES
      (1001, 1, 101, 11, 'confirmed', 'approved', '2026-12-01', '2026-12-03', '2026-11-28 08:00:00'),
      (2002, 2, 202, 22, 'confirmed', 'approved', '2026-12-01', '2026-12-03', '2026-11-28 08:00:00'),
      (1003, 1, 101, 11, 'confirmed', 'pending', '2026-11-20', '2026-11-21', '2026-11-28 00:00:00'),
      (2004, 2, 202, 22, 'confirmed', 'pending', '2026-11-20', '2026-11-21', '2026-11-28 00:00:00');
  `);
  return db;
}

test("reminder worker joins cars through the same tenant and stores tenant_id on every reminder", () => {
  const db = makeDb();
  try {
    const rows = db.prepare(`
      SELECT b.id, b.tenant_id AS tenantId, b.user_id AS userId, c.name AS carName, t.name AS tenantName
      FROM bookings b
      JOIN cars c ON c.id = b.car_id AND c.tenant_id = b.tenant_id
      JOIN tenants t ON t.id = b.tenant_id
      WHERE b.status = 'confirmed'
        AND b.review_status = 'approved'
        AND b.start_date = ?
      ORDER BY b.tenant_id, b.id
    `).all("2026-12-01");

    assert.deepEqual(rows.map(row => [row.id, row.tenantId, row.userId]), [
      [1001, 1, 11],
      [2002, 2, 22]
    ]);

    const insert = db.prepare(`
      INSERT OR IGNORE INTO booking_reminders
        (tenant_id, booking_id, reminder_type, target_date)
      VALUES (?, ?, 'pickup_tomorrow', ?)
    `);
    for (const row of rows) insert.run(row.tenantId, row.id, "2026-11-30");

    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM booking_reminders WHERE tenant_id = 1").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM booking_reminders WHERE tenant_id = 2").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM booking_reminders WHERE tenant_id = 1 AND booking_id = 2002").get().n, 0);
    assert.equal(insert.run(1, 1001, "2026-11-30").changes, 0, "duplicate reminder must be idempotent");
  } finally {
    db.close();
  }
});

test("tenant-scoped reminder dispatch cannot read another tenant's bookings", () => {
  const db = makeDb();
  try {
    const query = db.prepare(`
      SELECT b.id, b.tenant_id AS tenantId, b.user_id AS userId
      FROM bookings b
      JOIN cars c ON c.id = b.car_id AND c.tenant_id = b.tenant_id
      JOIN tenants t ON t.id = b.tenant_id
      WHERE b.status = 'confirmed'
        AND b.review_status = 'approved'
        AND b.start_date = ?
        AND b.tenant_id = ?
    `);
    assert.deepEqual(query.all("2026-12-01", 1).map(row => row.id), [1001]);
    assert.deepEqual(query.all("2026-12-01", 2).map(row => row.id), [2002]);
    assert.deepEqual(query.all("2026-12-01", 999), []);
  } finally {
    db.close();
  }
});

test("pending booking expiry updates only the selected tenant booking and writes tenant-local history", () => {
  const db = makeDb();
  try {
    const expired = db.prepare(`
      SELECT id, tenant_id AS tenantId, user_id AS userId
      FROM bookings
      WHERE status = 'confirmed'
        AND review_status = 'pending'
        AND created_at <= datetime('now', '-4 hours')
      ORDER BY tenant_id, id
    `).all();

    assert.deepEqual(expired.map(row => [row.id, row.tenantId]), [[1003, 1], [2004, 2]]);

    const update = db.prepare(`
      UPDATE bookings
      SET status = 'cancelled'
      WHERE id = ?
        AND tenant_id = ?
        AND status = 'confirmed'
        AND review_status = 'pending'
        AND created_at <= datetime('now', '-4 hours')
    `);
    const history = db.prepare(`
      INSERT INTO booking_status_history
        (tenant_id, booking_id, from_status, to_status, reason, actor_role)
      VALUES (?, ?, 'pending_review', 'cancelled', 'expired', 'system')
    `);

    for (const row of expired) {
      const result = update.run(row.id, row.tenantId);
      if (result.changes) history.run(row.tenantId, row.id);
    }

    assert.equal(db.prepare("SELECT status FROM bookings WHERE id = 1003 AND tenant_id = 1").get().status, "cancelled");
    assert.equal(db.prepare("SELECT status FROM bookings WHERE id = 2004 AND tenant_id = 2").get().status, "cancelled");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM booking_status_history WHERE tenant_id = 1 AND booking_id = 1003").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM booking_status_history WHERE tenant_id = 2 AND booking_id = 2004").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM booking_status_history WHERE tenant_id = 1 AND booking_id = 2004").get().n, 0);
  } finally {
    db.close();
  }
});

test("production background job source keeps tenant predicates and tenant-aware side effects", () => {
  const reminderStart = serverSource.indexOf("const dispatchBookingReminders=");
  const notifyStart = serverSource.indexOf("const notifyAdmin=");
  const expiryStart = serverSource.indexOf("const expirePendingBookingHolds=");
  const paymentRouteStart = serverSource.indexOf('app.post("/api/payments/tbank/notification"');

  assert.ok(reminderStart >= 0);
  assert.ok(notifyStart > reminderStart);
  assert.ok(expiryStart > notifyStart);
  assert.ok(paymentRouteStart > expiryStart);

  const reminderSource = serverSource.slice(reminderStart, notifyStart);
  const notifyAdminSource = serverSource.slice(notifyStart, expiryStart);
  const expirySource = serverSource.slice(expiryStart, paymentRouteStart);

  assert.match(reminderSource, /c\\.tenant_id\\s*=\\s*b\\.tenant_id/);
  assert.match(reminderSource, /t\\.id\\s*=\\s*b\\.tenant_id/);
  assert.match(reminderSource, /booking_reminders\\(tenant_id,booking_id,reminder_type,target_date\\)/);
  assert.match(reminderSource, /insert\\.run\\(row\\.tenantId,row\\.id,item\\.type,item\\.date\\)/);
  assert.match(reminderSource, /notify\\(row\\.userId,[\\s\\S]*?row\\.tenantId\\)/);
  assert.match(reminderSource, /b\\.tenant_id=\\?/);

  assert.match(notifyAdminSource, /SELECT slug FROM tenants WHERE id=\\?/);
  assert.match(notifyAdminSource, /getTenantTelegramConfig\\(tenant\\.slug\\)/);

  assert.match(expirySource, /SELECT id,tenant_id tenantId,user_id userId FROM bookings/);
  assert.match(expirySource, /WHERE id=\\? AND tenant_id=\\?/);
  assert.match(expirySource, /booking_status_history\\(tenant_id,booking_id/);
  assert.match(expirySource, /releasePromoRedemption\\(row\\.id,row\\.tenantId\\)/);
  assert.match(expirySource, /restoreLoyaltyForBooking\\(row\\.id,row\\.tenantId\\)/);
  assert.match(expirySource, /notify\\(row\\.userId,[\\s\\S]*?row\\.tenantId\\)/);
});
test("manual reminder endpoint dispatches only for the authenticated tenant context", () => {
  const routeStart = serverSource.indexOf('app.post("/api/admin/booking-reminders/run"');
  assert.ok(routeStart >= 0);
  const route = serverSource.slice(routeStart, routeStart + 650);
  assert.match(route, /auth,operationsAccess/);
  assert.match(route, /dispatchBookingReminders\(req\.tenant\.tenantId\)/);
  assert.match(route, /writeAudit\(req,"booking\.reminders\.dispatch"/);
});
