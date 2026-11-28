import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ensureTenantColumns } from "../src/tenant-schema.js";

function fixture() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE tenants(id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE);
    INSERT INTO tenants(id,slug) VALUES(7,'topavto');
    CREATE TABLE cars(id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE bookings(id INTEGER PRIMARY KEY, car_id INTEGER NOT NULL);
    INSERT INTO cars(id,name) VALUES(41,'Honda Freed');
    INSERT INTO bookings(id,car_id) VALUES(91,41);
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
