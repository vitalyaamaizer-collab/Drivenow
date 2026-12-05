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
    assert.ok(blockers.includes("invalid tenant insert guard: cars"));
    assert.ok(blockers.includes("invalid tenant update guard: cars"));
  } finally {
    db.close();
  }
});

test("second-tenant gate remains closed only for the remaining release blockers", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE tenants(id INTEGER PRIMARY KEY, slug TEXT UNIQUE, status TEXT)");
    db.exec("INSERT INTO tenants(id,slug,status) VALUES(1,'topavto','active')");
    const blockers = getTenantIsolationBlockers(db);
    assert.ok(blockers.includes("tenant-scoped backup and restore not implemented"));
    assert.ok(blockers.includes("T-Bank per-tenant credentials and live webhook verification pending"));
    assert.ok(!blockers.includes("tenant-scoped exports require independent isolation audit"));
    assert.ok(!blockers.includes("per-tenant notification credentials and delivery verification pending"));
    assert.ok(!blockers.includes("private file access tenant isolation audit not signed off"));
    assert.ok(!blockers.includes("background jobs and payment webhooks tenant isolation audit not signed off"));
    assert.ok(!blockers.includes("full tenant route SQL isolation audit not signed off"));
  } finally {
    db.close();
  }
});

test("tenant readiness detects existing cross-tenant foreign-key and user-membership links", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE tenants(id INTEGER PRIMARY KEY, slug TEXT UNIQUE, status TEXT);
      INSERT INTO tenants(id,slug,status) VALUES(1,'topavto','active'),(2,'other-rental','trial');
      CREATE TABLE users(id INTEGER PRIMARY KEY);
      INSERT INTO users(id) VALUES(10),(20);
      CREATE TABLE tenant_memberships(tenant_id INTEGER NOT NULL,user_id INTEGER NOT NULL,status TEXT NOT NULL);
      INSERT INTO tenant_memberships(tenant_id,user_id,status) VALUES(1,10,'active'),(2,20,'active');
      CREATE TABLE cars(id INTEGER PRIMARY KEY,tenant_id INTEGER NOT NULL);
      INSERT INTO cars(id,tenant_id) VALUES(100,1),(200,2);
      CREATE TABLE bookings(
        id INTEGER PRIMARY KEY,
        car_id INTEGER NOT NULL REFERENCES cars(id),
        user_id INTEGER NOT NULL REFERENCES users(id),
        tenant_id INTEGER NOT NULL
      );
      INSERT INTO bookings(id,car_id,user_id,tenant_id) VALUES(1,200,10,1),(2,100,20,1);
    `);
    const blockers = getTenantIsolationBlockers(db);
    const relationBlockers = blockers.filter(item => item.startsWith("cross-tenant relation rows: bookings"));
    assert.equal(relationBlockers.length, 2);
    assert.ok(relationBlockers.every(item => item.endsWith("(1)")));
  } finally {
    db.close();
  }
});


test("tenant readiness rejects no-op guards but accepts guards that validate tenant ownership", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE tenants(id INTEGER PRIMARY KEY, slug TEXT UNIQUE, status TEXT);
      INSERT INTO tenants(id,slug,status) VALUES(1,'topavto','active');
      CREATE TABLE cars(id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL);
      CREATE TRIGGER trg_cars_tenant_insert BEFORE INSERT ON cars
        WHEN NEW.tenant_id IS NULL OR NOT EXISTS (SELECT 1 FROM tenants WHERE id=NEW.tenant_id)
        BEGIN SELECT RAISE(ABORT, 'Invalid tenant_id'); END;
      CREATE TRIGGER trg_cars_tenant_update BEFORE UPDATE OF tenant_id ON cars
        WHEN NEW.tenant_id IS NULL OR NOT EXISTS (SELECT 1 FROM tenants WHERE id=NEW.tenant_id)
        BEGIN SELECT RAISE(ABORT, 'Invalid tenant_id'); END;
    `);
    const blockers = getTenantIsolationBlockers(db);
    assert.ok(!blockers.includes("invalid tenant insert guard: cars"));
    assert.ok(!blockers.includes("invalid tenant update guard: cars"));

    db.exec("DROP TRIGGER trg_cars_tenant_insert; CREATE TRIGGER trg_cars_tenant_insert BEFORE INSERT ON cars BEGIN SELECT 1; END;");
    const tampered = getTenantIsolationBlockers(db);
    assert.ok(tampered.includes("invalid tenant insert guard: cars"));
  } finally {
    db.close();
  }
});
