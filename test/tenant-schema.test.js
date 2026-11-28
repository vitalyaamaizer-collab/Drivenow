import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ensureTenantColumns } from "../src/tenant-schema.js";

function fixture() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE tenants(id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE);
    INSERT INTO tenants(id,slug) VALUES(7,'topavto'),(8,'other-rental');
    CREATE TABLE users(id INTEGER PRIMARY KEY);
    INSERT INTO users(id) VALUES(1),(2);
    CREATE TABLE tenant_memberships(
      id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'active'
    );
    INSERT INTO tenant_memberships(id,tenant_id,user_id,status) VALUES(1,7,1,'active'),(2,8,2,'active');
    CREATE TABLE cars(id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE bookings(
      id INTEGER PRIMARY KEY,
      car_id INTEGER NOT NULL REFERENCES cars(id),
      user_id INTEGER REFERENCES users(id)
    );
    INSERT INTO cars(id,name) VALUES(41,'Honda Freed');
    INSERT INTO bookings(id,car_id,user_id) VALUES(91,41,1);
  `);
  return db;
}

test("adds tenant_id while preserving legacy IDs and row counts", () => {
  const db = fixture();
  try {
    ensureTenantColumns(db, 7, ["cars", "bookings"]);
    assert.deepEqual(db.prepare("SELECT id,name,tenant_id FROM cars").get(), {
      id: 41, name: "Honda Freed", tenant_id: 7
    });
    assert.deepEqual(db.prepare("SELECT id,car_id,tenant_id FROM bookings").get(), {
      id: 91, car_id: 41, tenant_id: 7
    });
    assert.equal(db.prepare("SELECT COUNT(*) count FROM cars").get().count, 1);
    assert.equal(db.prepare("SELECT COUNT(*) count FROM bookings").get().count, 1);
  } finally {
    db.close();
  }
});

test("defaults legacy inserts to TopAvto and rejects unknown tenant IDs", () => {
  const db = fixture();
  try {
    ensureTenantColumns(db, 7, ["cars", "bookings"]);
    db.prepare("INSERT INTO cars(id,name) VALUES(42,'Toyota Passo')").run();
    assert.equal(db.prepare("SELECT tenant_id FROM cars WHERE id=42").get().tenant_id, 7);
    assert.throws(
      () => db.prepare("INSERT INTO cars(id,name,tenant_id) VALUES(43,'Bad car',999)").run(),
      /Invalid tenant_id/
    );
    assert.throws(
      () => db.prepare("UPDATE cars SET tenant_id=999 WHERE id=42").run(),
      /Invalid tenant_id/
    );
    assert.throws(
      () => db.prepare("DELETE FROM tenants WHERE id=7").run(),
      /Tenant still owns business data/
    );
    assert.throws(
      () => db.prepare("UPDATE tenants SET id=8 WHERE id=7").run(),
      /Tenant ID cannot change while business data exists/
    );
  } finally {
    db.close();
  }
});

test("blocks cross-tenant references to cars and users", () => {
  const db = fixture();
  try {
    ensureTenantColumns(db, 7, ["cars", "bookings"]);
    db.prepare("INSERT INTO cars(id,name,tenant_id) VALUES(51,'Other rental car',8)").run();
    assert.throws(
      () => db.prepare("INSERT INTO bookings(id,car_id,user_id) VALUES(92,51,1)").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("INSERT INTO bookings(id,car_id,user_id) VALUES(93,41,2)").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("UPDATE bookings SET car_id=51 WHERE id=91").run(),
      /Cross-tenant relation is not allowed/
    );
    assert.throws(
      () => db.prepare("UPDATE cars SET tenant_id=8 WHERE id=41").run(),
      /Tenant ownership cannot change while related rows exist/
    );
    db.prepare("INSERT INTO bookings(id,car_id,user_id,tenant_id) VALUES(94,51,2,8)").run();
    assert.equal(db.prepare("SELECT tenant_id FROM bookings WHERE id=94").get().tenant_id, 8);
  } finally {
    db.close();
  }
});

test("migration is idempotent and rolls back partial DDL when a required table is missing", () => {
  const db = fixture();
  try {
    ensureTenantColumns(db, 7, ["cars", "bookings"]);
    ensureTenantColumns(db, 7, ["cars", "bookings"]);
    assert.equal(db.pragma("table_info(cars)").filter(column => column.name === "tenant_id").length, 1);
  } finally {
    db.close();
  }

  const rollbackDb = new Database(":memory:");
  try {
    rollbackDb.exec("CREATE TABLE tenants(id INTEGER PRIMARY KEY); INSERT INTO tenants(id) VALUES(7); CREATE TABLE cars(id INTEGER PRIMARY KEY);");
    assert.throws(
      () => ensureTenantColumns(rollbackDb, 7, ["cars", "missing_table"]),
      /Tenant-owned table is missing/
    );
    assert.equal(rollbackDb.pragma("table_info(cars)").some(column => column.name === "tenant_id"), false);
  } finally {
    rollbackDb.close();
  }
});
