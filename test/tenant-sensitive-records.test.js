import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ensureTenantColumns } from "../src/tenant-schema.js";

function databaseWithTwoTenants() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE tenants (id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL);
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE tenant_memberships (
      tenant_id INTEGER NOT NULL REFERENCES tenants(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      status TEXT NOT NULL,
      PRIMARY KEY(tenant_id,user_id)
    );
    CREATE TABLE cars (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE bookings (
      id INTEGER PRIMARY KEY,
      car_id INTEGER NOT NULL REFERENCES cars(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      status TEXT NOT NULL
    );
    CREATE TABLE documents (
      id INTEGER PRIMARY KEY,
      booking_id INTEGER NOT NULL REFERENCES bookings(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      stored_name TEXT NOT NULL
    );
    CREATE TABLE payments (
      id INTEGER PRIMARY KEY,
      booking_id INTEGER NOT NULL REFERENCES bookings(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      status TEXT NOT NULL
    );
    CREATE TABLE notifications (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      title TEXT NOT NULL
    );
    CREATE TABLE vehicle_events (
      id INTEGER PRIMARY KEY,
      booking_id INTEGER NOT NULL REFERENCES bookings(id),
      car_id INTEGER NOT NULL REFERENCES cars(id),
      event_type TEXT NOT NULL
    );
    CREATE TABLE vehicle_event_photos (
      id INTEGER PRIMARY KEY,
      vehicle_event_id INTEGER NOT NULL REFERENCES vehicle_events(id),
      stored_name TEXT NOT NULL
    );
    INSERT INTO tenants(id,slug) VALUES(1,'topavto'),(2,'rental-two');
    INSERT INTO users(id,name) VALUES(11,'Customer A'),(22,'Customer B');
    INSERT INTO tenant_memberships(tenant_id,user_id,status) VALUES(1,11,'active'),(2,22,'active');
  `);
  ensureTenantColumns(db, 1, [
    "cars","bookings","documents","payments","notifications",
    "vehicle_events","vehicle_event_photos"
  ]);
  db.exec(`
    INSERT INTO cars(id,name,tenant_id) VALUES(101,'Car A',1),(202,'Car B',2);
    INSERT INTO bookings(id,car_id,user_id,status,tenant_id) VALUES
      (1001,101,11,'confirmed',1),(2002,202,22,'confirmed',2);
    INSERT INTO documents(id,booking_id,user_id,stored_name,tenant_id) VALUES
      (3001,1001,11,'doc-a',1),(3002,2002,22,'doc-b',2);
    INSERT INTO payments(id,booking_id,user_id,status,tenant_id) VALUES
      (4001,1001,11,'paid',1),(4002,2002,22,'paid',2);
    INSERT INTO notifications(id,user_id,title,tenant_id) VALUES
      (5001,11,'Notice A',1),(5002,22,'Notice B',2);
    INSERT INTO vehicle_events(id,booking_id,car_id,event_type,tenant_id) VALUES
      (6001,1001,101,'handover',1),(6002,2002,202,'handover',2);
    INSERT INTO vehicle_event_photos(id,vehicle_event_id,stored_name,tenant_id) VALUES
      (7001,6001,'photo-a',1),(7002,6002,'photo-b',2);
  `);
  return db;
}

test("documents, payments, notifications and inspection photos remain tenant-local", () => {
  const db = databaseWithTwoTenants();
  try {
    for (const table of ["documents","payments","notifications","vehicle_events","vehicle_event_photos"]) {
      assert.equal(db.prepare(`SELECT COUNT(*) count FROM ${table} WHERE tenant_id=?`).get(1).count, 1);
      assert.equal(db.prepare(`SELECT COUNT(*) count FROM ${table} WHERE tenant_id=?`).get(2).count, 1);
    }

    assert.equal(db.prepare("SELECT id FROM documents WHERE id=? AND tenant_id=?").get(3002,1), undefined);
    assert.equal(db.prepare("SELECT id FROM payments WHERE id=? AND tenant_id=?").get(4002,1), undefined);
    assert.equal(db.prepare("SELECT id FROM vehicle_event_photos WHERE id=? AND tenant_id=?").get(7002,1), undefined);
    assert.equal(db.prepare("UPDATE documents SET stored_name='stolen' WHERE id=? AND tenant_id=?").run(3002,1).changes,0);
    assert.equal(db.prepare("UPDATE payments SET status='refunded' WHERE id=? AND tenant_id=?").run(4002,1).changes,0);
    assert.equal(db.prepare("DELETE FROM notifications WHERE id=? AND tenant_id=?").run(5002,1).changes,0);

    assert.throws(
      () => db.prepare("INSERT INTO documents(id,booking_id,user_id,stored_name,tenant_id) VALUES(8001,2002,11,'cross-doc',1)").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("INSERT INTO documents(id,booking_id,user_id,stored_name,tenant_id) VALUES(8002,1001,22,'cross-user-doc',1)").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("INSERT INTO payments(id,booking_id,user_id,status,tenant_id) VALUES(8003,2002,11,'pending',1)").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("INSERT INTO notifications(id,user_id,title,tenant_id) VALUES(8004,22,'cross-tenant',1)").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("INSERT INTO vehicle_events(id,booking_id,car_id,event_type,tenant_id) VALUES(8005,1001,202,'return',1)").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("INSERT INTO vehicle_event_photos(id,vehicle_event_id,stored_name,tenant_id) VALUES(8006,6002,'cross-photo',1)").run(),
      /Cross-tenant relation is not allowed/
    );

    // Updates must be guarded just as strictly as inserts: changing a foreign
    // key after creation must not attach an existing tenant record elsewhere.
    assert.throws(
      () => db.prepare("UPDATE documents SET booking_id=2002 WHERE id=3001").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("UPDATE documents SET user_id=22 WHERE id=3001").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("UPDATE payments SET booking_id=2002 WHERE id=4001").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("UPDATE payments SET user_id=22 WHERE id=4001").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("UPDATE notifications SET user_id=22 WHERE id=5001").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("UPDATE vehicle_events SET car_id=202 WHERE id=6001").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("UPDATE vehicle_events SET booking_id=2002 WHERE id=6001").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("UPDATE vehicle_event_photos SET vehicle_event_id=6002 WHERE id=7001").run(),
      /Cross-tenant relation is not allowed/
    );

    assert.equal(db.prepare("SELECT stored_name FROM documents WHERE id=3002").get().stored_name,"doc-b");
    assert.equal(db.prepare("SELECT status FROM payments WHERE id=4002").get().status,"paid");
    assert.equal(db.prepare("SELECT title FROM notifications WHERE id=5002").get().title,"Notice B");
  } finally {
    db.close();
  }
});
