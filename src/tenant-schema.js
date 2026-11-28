/**
 * Add tenant ownership columns to legacy business tables without rebuilding
 * them or changing primary keys. The temporary default keeps the current
 * single-tenant TopAvto deployment compatible until every write path passes
 * req.tenant.tenantId explicitly.
 */
export const TENANT_OWNED_TABLES = [
  "cars", "bookings", "documents", "payments", "notifications",
  "profile_documents", "vehicle_events", "vehicle_event_photos", "penalties",
  "contract_signatures", "vehicle_event_odometer_corrections", "vehicle_maintenance",
  "vehicle_expenses", "booking_status_history", "promo_codes", "promo_redemptions",
  "extra_services", "booking_extras", "audit_logs", "loyalty_settings",
  "loyalty_ledger", "vehicle_incidents", "booking_deposits", "payment_refunds",
  "booking_cancellation_requests", "maintenance_alerts", "booking_reminders",
  "booking_extension_requests", "vehicle_preparation_checks", "vehicle_documents",
  "vehicle_document_alerts", "customer_notes"
];

export function ensureTenantColumns(db, tenantId, tables = TENANT_OWNED_TABLES) {
  if (!Number.isSafeInteger(Number(tenantId)) || Number(tenantId) <= 0) {
    throw new Error("A valid TopAvto tenant ID is required for tenant schema migration");
  }

  const migrate = db.transaction(() => {
    for (const table of tables) {
      if (!/^[a-z][a-z0-9_]*$/.test(table)) {
        throw new Error("Invalid tenant-owned table name in migration list");
      }
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
      if (!exists) throw new Error(`Tenant-owned table is missing: ${table}`);

      const columns = db.pragma(`table_info(${table})`);
      if (!columns.some(column => column.name === "tenant_id")) {
        db.exec(`ALTER TABLE "${table}" ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT ${Number(tenantId)}`);
      } else {
        db.prepare(`UPDATE "${table}" SET tenant_id=? WHERE tenant_id IS NULL`).run(Number(tenantId));
      }

      db.exec(`CREATE INDEX IF NOT EXISTS "idx_${table}_tenant_id" ON "${table}"(tenant_id)`);
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS "trg_${table}_tenant_insert"
        BEFORE INSERT ON "${table}"
        WHEN NEW.tenant_id IS NULL OR NOT EXISTS (SELECT 1 FROM tenants WHERE id=NEW.tenant_id)
        BEGIN
          SELECT RAISE(ABORT, 'Invalid tenant_id');
        END;
        CREATE TRIGGER IF NOT EXISTS "trg_${table}_tenant_update"
        BEFORE UPDATE OF tenant_id ON "${table}"
        WHEN NEW.tenant_id IS NULL OR NOT EXISTS (SELECT 1 FROM tenants WHERE id=NEW.tenant_id)
        BEGIN
          SELECT RAISE(ABORT, 'Invalid tenant_id');
        END;
      `);

      const invalid = db.prepare(`SELECT COUNT(*) AS count FROM "${table}" t LEFT JOIN tenants n ON n.id=t.tenant_id WHERE t.tenant_id IS NULL OR n.id IS NULL`).get().count;
      if (invalid) throw new Error(`Tenant ownership validation failed for ${table}: ${invalid} rows`);
    }
    const tenantReferences = tables
      .map(table => `EXISTS (SELECT 1 FROM "${table}" WHERE tenant_id=OLD.id)`)
      .join(" OR ");
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_tenants_prevent_delete
      BEFORE DELETE ON tenants
      WHEN ${tenantReferences}
      BEGIN
        SELECT RAISE(ABORT, 'Tenant still owns business data');
      END;
      CREATE TRIGGER IF NOT EXISTS trg_tenants_prevent_id_change
      BEFORE UPDATE OF id ON tenants
      WHEN OLD.id <> NEW.id AND (${tenantReferences})
      BEGIN
        SELECT RAISE(ABORT, 'Tenant ID cannot change while business data exists');
      END;
    `);
  });

  migrate();
}
