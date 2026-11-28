import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ensureTenantColumns, ensureTenantScopedProfileDocumentUniqueness, ensureTenantScopedCatalogCodes } from "../src/tenant-schema.js";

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


test("profile document uniqueness is tenant-local while preserving legacy IDs", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE users(id INTEGER PRIMARY KEY);
      INSERT INTO users(id) VALUES(1);
      CREATE TABLE profile_documents(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        document_type TEXT NOT NULL,
        original_name TEXT NOT NULL,
        stored_name TEXT NOT NULL UNIQUE,
        mime_type TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        tenant_id INTEGER NOT NULL,
        UNIQUE(user_id,document_type)
      );
      INSERT INTO profile_documents(id,user_id,document_type,original_name,stored_name,mime_type,tenant_id)
        VALUES(12,1,'passport','passport.pdf','old-file.pdf','application/pdf',7);
      CREATE TRIGGER trg_custom_user_guard AFTER INSERT ON users BEGIN SELECT 1; END;
    `);
    ensureTenantScopedProfileDocumentUniqueness(db);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='trg_custom_user_guard'").get(), "unrelated application triggers must survive schema rebuilds");
    const old = db.prepare("SELECT id,tenant_id,stored_name FROM profile_documents").get();
    assert.deepEqual(old, { id: 12, tenant_id: 7, stored_name: "old-file.pdf" });
    db.prepare("INSERT INTO profile_documents(user_id,document_type,original_name,stored_name,mime_type,tenant_id) VALUES(1,'passport','other.pdf','other-file.pdf','application/pdf',8)").run();
    assert.equal(db.prepare("SELECT COUNT(*) count FROM profile_documents WHERE user_id=1 AND document_type='passport'").get().count, 2);
    assert.throws(() => db.prepare("INSERT INTO profile_documents(user_id,document_type,original_name,stored_name,mime_type,tenant_id) VALUES(1,'passport','dup.pdf','dup-file.pdf','application/pdf',7)").run(), /UNIQUE/);
    ensureTenantScopedProfileDocumentUniqueness(db);
    assert.equal(db.prepare("SELECT COUNT(*) count FROM profile_documents").get().count, 2);
  } finally {
    db.close();
  }
});


test("catalog codes become unique per tenant and child foreign keys survive", () => {
  const db = new Database(":memory:");
  try {
    db.pragma("foreign_keys = ON");
    db.exec(`
      CREATE TABLE tenants(id INTEGER PRIMARY KEY); INSERT INTO tenants VALUES(7),(8);
      CREATE TABLE promo_codes(
        id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE COLLATE NOCASE,
        discount_type TEXT NOT NULL, discount_value INTEGER NOT NULL, max_uses INTEGER,
        used_count INTEGER NOT NULL DEFAULT 0, starts_at TEXT, ends_at TEXT,
        active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        tenant_id INTEGER NOT NULL
      );
      CREATE TABLE promo_redemptions(id INTEGER PRIMARY KEY, promo_code_id INTEGER NOT NULL REFERENCES promo_codes(id), tenant_id INTEGER NOT NULL);
      CREATE TABLE extra_services(
        id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE COLLATE NOCASE,
        name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', price_type TEXT NOT NULL,
        price INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, tenant_id INTEGER NOT NULL
      );
      CREATE TABLE booking_extras(id INTEGER PRIMARY KEY, service_id INTEGER NOT NULL REFERENCES extra_services(id), tenant_id INTEGER NOT NULL);
      INSERT INTO promo_codes(id,code,discount_type,discount_value,tenant_id) VALUES(3,'WELCOME','fixed',500,7);
      INSERT INTO promo_redemptions(id,promo_code_id,tenant_id) VALUES(30,3,7);
      INSERT INTO extra_services(id,code,name,price_type,price,tenant_id) VALUES(4,'DELIVERY','Delivery','fixed',300,7);
      INSERT INTO booking_extras(id,service_id,tenant_id) VALUES(40,4,7);
    `);
    ensureTenantColumns(db, 7, ["promo_codes", "promo_redemptions", "extra_services", "booking_extras"]);
    ensureTenantScopedCatalogCodes(db);
    ensureTenantColumns(db, 7, ["promo_codes", "promo_redemptions", "extra_services", "booking_extras"]);
    db.prepare("INSERT INTO promo_codes(code,discount_type,discount_value,tenant_id) VALUES('welcome','fixed',700,8)").run();
    db.prepare("INSERT INTO extra_services(code,name,price_type,price,tenant_id) VALUES('delivery','Delivery 2','fixed',400,8)").run();
    assert.equal(db.prepare("SELECT COUNT(*) count FROM promo_codes").get().count, 2);
    assert.equal(db.prepare("SELECT COUNT(*) count FROM extra_services").get().count, 2);
    assert.equal(db.prepare("SELECT promo_code_id FROM promo_redemptions WHERE id=30").get().promo_code_id, 3);
    assert.equal(db.prepare("SELECT service_id FROM booking_extras WHERE id=40").get().service_id, 4);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    assert.throws(() => db.prepare("INSERT INTO promo_redemptions(id,promo_code_id,tenant_id) VALUES(31,3,8)").run(), /Cross-tenant relation is not allowed/);
    assert.throws(() => db.prepare("INSERT INTO booking_extras(id,service_id,tenant_id) VALUES(41,4,8)").run(), /Cross-tenant relation is not allowed/);
    ensureTenantScopedCatalogCodes(db);
  } finally {
    db.close();
  }
});
