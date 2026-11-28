import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { getTenantIsolationBlockers } from "../src/tenant-readiness.js";

test("tenant readiness gate reports missing tenant tables and compatibility defaults", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE tenants(id INTEGER PRIMARY KEY, slug TEXT UNIQUE, status TEXT)");
    db.exec("CREATE TABLE cars(id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1)");
    const blockers = getTenantIsolationBlockers(db);
    assert.ok(blockers.includes("tenant_id default: cars"));
    assert.ok(blockers.includes("missing tenant insert guard: cars"));
    assert.ok(blockers.includes("missing table: bookings"));
    assert.ok(blockers.some(item => item.startsWith("missing tenant unique constraint:")));
  } finally {
    db.close();
  }
});

test("tenant readiness gate rejects orphaned tenant-owned records", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE tenants(id INTEGER PRIMARY KEY, slug TEXT UNIQUE, status TEXT)");
    db.exec("CREATE TABLE cars(id INTEGER PRIMARY KEY, tenant_id INTEGER)");
    db.exec("CREATE TRIGGER trg_cars_tenant_insert BEFORE INSERT ON cars BEGIN SELECT 1; END");
    db.exec("CREATE TRIGGER trg_cars_tenant_update BEFORE UPDATE ON cars BEGIN SELECT 1; END");
    db.exec("INSERT INTO cars(id,tenant_id) VALUES(1,999)");
    const blockers = getTenantIsolationBlockers(db);
    assert.ok(blockers.includes("invalid tenant_id rows: cars (1)"));
  } finally {
    db.close();
  }
});


test("second-tenant gate remains closed for unfinished cross-cutting isolation work", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE tenants(id INTEGER PRIMARY KEY, slug TEXT UNIQUE, status TEXT)");
    db.exec("INSERT INTO tenants(id,slug,status) VALUES(1,'topavto','active')");
    const blockers = getTenantIsolationBlockers(db);
    assert.ok(blockers.includes("tenant-scoped backup and restore not implemented"));
    assert.ok(blockers.includes("tenant-scoped exports not implemented"));
    assert.ok(blockers.includes("per-tenant notification provider configuration not complete"));
    assert.ok(blockers.includes("private file access tenant isolation audit not signed off"));
    assert.ok(blockers.includes("background jobs and payment webhooks tenant isolation audit not signed off"));
    assert.ok(blockers.includes("full tenant route SQL isolation audit not signed off"));
  } finally {
    db.close();
  }
});
