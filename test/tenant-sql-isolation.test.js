import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ensureTenantColumns } from "../src/tenant-schema.js";

function createTenantDatabase() {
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
      tenant_id INTEGER NOT NULL REFERENCES tenants(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      status TEXT NOT NULL,
      PRIMARY KEY (tenant_id, user_id)
    );
    CREATE TABLE cars (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE bookings (
      id INTEGER PRIMARY KEY,
      car_id INTEGER NOT NULL REFERENCES cars(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      status TEXT NOT NULL
    );
    INSERT INTO tenants(id,slug,name,status) VALUES
      (1,'topavto','TopAvto','active'),
      (2,'rental-two','Rental Two','active');
    INSERT INTO users(id,name) VALUES (11,'Customer A'),(22,'Customer B');
    INSERT INTO tenant_memberships(tenant_id,user_id,status) VALUES
      (1,11,'active'),(2,22,'active');
  `);
  ensureTenantColumns(db, 1, ["cars", "bookings"]);
  db.exec(`
    INSERT INTO cars(id,name,tenant_id) VALUES (101,'Car A',1),(202,'Car B',2);
    INSERT INTO bookings(id,car_id,user_id,status,tenant_id) VALUES
      (1001,101,11,'pending',1),(2002,202,22,'pending',2);
  `);
  return db;
}

test("two-tenant SQL isolation protects reads, writes, deletes and parent relations", () => {
  const db = createTenantDatabase();
  try {
    assert.deepEqual(db.prepare("SELECT id FROM cars WHERE tenant_id=? ORDER BY id").all(1).map(row => row.id), [101]);
    assert.deepEqual(db.prepare("SELECT id FROM cars WHERE tenant_id=? ORDER BY id").all(2).map(row => row.id), [202]);
    assert.deepEqual(db.prepare("SELECT id FROM bookings WHERE tenant_id=?").all(1).map(row => row.id), [1001]);
    assert.deepEqual(db.prepare("SELECT id FROM bookings WHERE tenant_id=?").all(2).map(row => row.id), [2002]);

    assert.equal(db.prepare("UPDATE cars SET name=? WHERE id=? AND tenant_id=?").run("Tampered",202,1).changes,0);
    assert.equal(db.prepare("UPDATE bookings SET status=? WHERE id=? AND tenant_id=?").run("confirmed",2002,1).changes,0);
    assert.equal(db.prepare("DELETE FROM cars WHERE id=? AND tenant_id=?").run(202,1).changes,0);
    assert.equal(db.prepare("DELETE FROM bookings WHERE id=? AND tenant_id=?").run(2002,1).changes,0);

    assert.throws(
      () => db.prepare("INSERT INTO bookings(id,car_id,user_id,status,tenant_id) VALUES(3003,202,11,'pending',1)").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("INSERT INTO bookings(id,car_id,user_id,status,tenant_id) VALUES(3004,101,22,'pending',1)").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("UPDATE bookings SET car_id=202 WHERE id=1001 AND tenant_id=1").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("UPDATE cars SET tenant_id=2 WHERE id=101").run(),
      /Tenant ownership cannot change while related rows exist/
    );
    assert.equal(db.prepare("SELECT name FROM cars WHERE id=202").get().name,"Car B");
    assert.equal(db.prepare("SELECT status FROM bookings WHERE id=2002").get().status,"pending");
  } finally {
    db.close();
  }
});
