/**
 * Add tenant ownership columns to legacy business tables without rebuilding
 * them or changing primary keys. The temporary default keeps the current
 * single-tenant TopAvto deployment compatible until every write path passes
 * req.tenant.tenantId explicitly.
 */
export const TENANT_OWNED_TABLES = [
  "cars", "bookings", "documents", "payments", "notifications", "tenant_settings", "tenant_domains",
  "profile_documents", "vehicle_events", "vehicle_event_photos", "penalties",
  "contract_signatures", "vehicle_event_odometer_corrections", "vehicle_maintenance",
  "vehicle_expenses", "booking_status_history", "promo_codes", "promo_redemptions",
  "extra_services", "booking_extras", "audit_logs", "loyalty_settings",
  "loyalty_ledger", "vehicle_incidents", "booking_deposits", "payment_refunds",
  "booking_cancellation_requests", "maintenance_alerts", "booking_reminders",
  "booking_extension_requests", "vehicle_preparation_checks", "vehicle_documents",
  "vehicle_document_alerts", "customer_notes"
];

function dropTenantTriggersForRebuild(db) {
  const triggers = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all();
  for (const trigger of triggers) {
    const name = String(trigger.name);
    const isTenantGuard = name.startsWith("trg_tenants_prevent_") || /^trg_[a-z][a-z0-9_]*_tenant_/i.test(name);
    if (!isTenantGuard) continue;
    // Schema rebuilds can temporarily remove a parent table while SQLite
    // validates triggers on other tables. Drop the complete tenant guard set
    // for the duration of the rebuild, then recreate it from the live schema.
    // The application is still in startup migration and accepts no requests.
    db.exec(`DROP TRIGGER IF EXISTS "${trigger.name.replace(/"/g, '""')}"`);
  }
}

function restoreTenantTriggers(db) {
  const hasRegistry = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tenants'").get();
  if (!hasRegistry) return;
  const tenantId = db.prepare("SELECT id FROM tenants ORDER BY id LIMIT 1").get()?.id;
  if (!tenantId) return;
  const tables = TENANT_OWNED_TABLES.filter(table =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
  );
  if (tables.length) ensureTenantColumns(db, Number(tenantId), tables);
}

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

    // Enforce tenant consistency for every declared foreign key that points to
    // another tenant-owned table. References to users are checked against the
    // user's membership in this tenant (users remain a global identity table).
    const tenantOwned = new Set(tables);
    for (const childTable of tables) {
      const foreignKeys = db.pragma(`foreign_key_list(${childTable})`);
      const groups = new Map();
      for (const fk of foreignKeys) {
        if (!/^[a-z][a-z0-9_]*$/i.test(fk.table) ||
            !/^[a-z][a-z0-9_]*$/i.test(fk.from) ||
            !/^[a-z][a-z0-9_]*$/i.test(fk.to)) {
          throw new Error(`Invalid foreign key metadata in ${childTable}`);
        }
        if (!tenantOwned.has(fk.table) && fk.table !== "users") continue;
        const group = groups.get(fk.id) || [];
        group.push(fk);
        groups.set(fk.id, group);
      }

      for (const [foreignKeyId, parts] of groups) {
        const parentTable = parts[0].table;
        if (parts.some(part => part.table !== parentTable)) {
          throw new Error(`Inconsistent foreign key metadata in ${childTable}`);
        }
        const allPresent = parts.map(part => `NEW."${part.from}" IS NOT NULL`).join(" AND ");
        const keyMatch = parts.map(part => `parent."${part.to}"=NEW."${part.from}"`).join(" AND ");
        const parentCheck = parentTable === "users"
          ? `EXISTS (SELECT 1 FROM users parent JOIN tenant_memberships tm ON tm.user_id=parent.id WHERE parent.id=NEW."${parts[0].from}" AND tm.tenant_id=NEW.tenant_id)`
          : `EXISTS (SELECT 1 FROM "${parentTable}" parent WHERE ${keyMatch} AND parent.tenant_id=NEW.tenant_id)`;
        const triggerBase = `trg_${childTable}_tenant_fk_${foreignKeyId}`;
        const updateColumns = [...new Set([...parts.map(part => part.from), "tenant_id"])]
          .map(column => `"${column}"`).join(",");
        const parentKeyMatch = parts.map(part => `child."${part.from}"=OLD."${part.to}"`).join(" AND ");
        const parentGuard = parentTable === "users" ? "" : `
          CREATE TRIGGER IF NOT EXISTS "${triggerBase}_parent_update"
          BEFORE UPDATE OF tenant_id ON "${parentTable}"
          WHEN EXISTS (
            SELECT 1 FROM "${childTable}" child
            WHERE ${parentKeyMatch} AND child.tenant_id<>NEW.tenant_id
          )
          BEGIN
            SELECT RAISE(ABORT, 'Tenant ownership cannot change while related rows exist');
          END;
        `;
        db.exec(`
          CREATE TRIGGER IF NOT EXISTS "${triggerBase}_insert"
          BEFORE INSERT ON "${childTable}"
          WHEN ${allPresent} AND NOT ${parentCheck}
          BEGIN
            SELECT RAISE(ABORT, 'Cross-tenant relation is not allowed');
          END;
          CREATE TRIGGER IF NOT EXISTS "${triggerBase}_update"
          BEFORE UPDATE OF ${updateColumns} ON "${childTable}"
          WHEN ${allPresent} AND NOT ${parentCheck}
          BEGIN
            SELECT RAISE(ABORT, 'Cross-tenant relation is not allowed');
          END;
          ${parentGuard}
        `);
      }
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


/**
 * Replace the legacy global (user_id, document_type) uniqueness rule with
 * tenant-local uniqueness. IDs and existing file references are preserved.
 * Called after the initial tenant-column pass; the tenant guards are then
 * reinstalled on the rebuilt table.
 */
export function ensureTenantScopedProfileDocumentUniqueness(db) {
  const columns = db.pragma("table_info(profile_documents)");
  const names = new Set(columns.map(column => column.name));
  if (!names.has("tenant_id")) {
    throw new Error("profile_documents tenant_id migration must run first");
  }
  const indexes = db.prepare("PRAGMA index_list(profile_documents)").all();
  const legacyUnique = indexes.some(index => {
    if (!index.unique || !String(index.name).startsWith("sqlite_autoindex")) return false;
    const fields = db.prepare(`PRAGMA index_info("${index.name}")`).all().map(row => row.name);
    return fields.join(",") === "user_id,document_type";
  });
  const tenantUnique = indexes.some(index => {
    if (!index.unique) return false;
    const fields = db.prepare(`PRAGMA index_info("${index.name}")`).all().map(row => row.name);
    return fields.join(",") === "tenant_id,user_id,document_type";
  });
  if (!legacyUnique || tenantUnique) return;

  dropTenantTriggersForRebuild(db);
  const migrate = db.transaction(() => {
    db.exec(`
      CREATE TABLE profile_documents_tenant_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        document_type TEXT NOT NULL CHECK(document_type IN ('passport','driver_license')),
        original_name TEXT NOT NULL,
        stored_name TEXT NOT NULL UNIQUE,
        mime_type TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        tenant_id INTEGER NOT NULL,
        UNIQUE(tenant_id,user_id,document_type)
      );
      INSERT INTO profile_documents_tenant_new
        (id,user_id,document_type,original_name,stored_name,mime_type,created_at,tenant_id)
      SELECT id,user_id,document_type,original_name,stored_name,mime_type,created_at,tenant_id
      FROM profile_documents;
      DROP TABLE profile_documents;
      ALTER TABLE profile_documents_tenant_new RENAME TO profile_documents;
      CREATE INDEX IF NOT EXISTS idx_profile_documents_user
        ON profile_documents(tenant_id,user_id);
    `);
  });
  try {
    migrate();
  } finally {
    restoreTenantTriggers(db);
  }
}


/**
 * Make catalog codes unique inside an organization, not across the whole SaaS.
 * Rebuilds the two parent tables without changing IDs; child foreign-key
 * definitions keep their stable table names. FK enforcement is paused only
 * around this transactional schema rebuild and checked immediately after.
 */
export function ensureTenantScopedCatalogCodes(db) {
  const definitions = {
    promo_codes: `
      CREATE TABLE promo_codes_tenant_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL COLLATE NOCASE,
        discount_type TEXT NOT NULL CHECK(discount_type IN ('percent','fixed')),
        discount_value INTEGER NOT NULL CHECK(discount_value>0),
        max_uses INTEGER,
        used_count INTEGER NOT NULL DEFAULT 0,
        starts_at TEXT,
        ends_at TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        tenant_id INTEGER NOT NULL,
        UNIQUE(tenant_id,code)
      );
      INSERT INTO promo_codes_tenant_new
        (id,code,discount_type,discount_value,max_uses,used_count,starts_at,ends_at,active,created_at,tenant_id)
      SELECT id,code,discount_type,discount_value,max_uses,used_count,starts_at,ends_at,active,created_at,tenant_id
      FROM promo_codes;
      DROP TABLE promo_codes;
      ALTER TABLE promo_codes_tenant_new RENAME TO promo_codes;
    `,
    extra_services: `
      CREATE TABLE extra_services_tenant_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL COLLATE NOCASE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        price_type TEXT NOT NULL CHECK(price_type IN ('daily','fixed')),
        price INTEGER NOT NULL CHECK(price>=0),
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        tenant_id INTEGER NOT NULL,
        UNIQUE(tenant_id,code)
      );
      INSERT INTO extra_services_tenant_new
        (id,code,name,description,price_type,price,active,created_at,tenant_id)
      SELECT id,code,name,description,price_type,price,active,created_at,tenant_id
      FROM extra_services;
      DROP TABLE extra_services;
      ALTER TABLE extra_services_tenant_new RENAME TO extra_services;
    `
  };

  const needsRebuild = [];
  for (const table of Object.keys(definitions)) {
    const indexes = db.prepare(`PRAGMA index_list("${table}")`).all();
    const legacy = indexes.some(index => {
      if (!index.unique || !String(index.name).startsWith("sqlite_autoindex")) return false;
      const fields = db.prepare(`PRAGMA index_info("${index.name}")`).all().map(row => row.name);
      return fields.join(",") === "code";
    });
    if (legacy) needsRebuild.push(table);
  }
  if (!needsRebuild.length) return;

  db.pragma("foreign_keys = OFF");
  try {
    dropTenantTriggersForRebuild(db);
    const migrate = db.transaction(() => {
      for (const table of needsRebuild) db.exec(definitions[table]);
    });
    migrate();
  } finally {
    db.pragma("foreign_keys = ON");
    restoreTenantTriggers(db);
  }
  const violations = db.pragma("foreign_key_check");
  if (violations.length) {
    throw new Error("Tenant catalog migration left foreign-key violations");
  }
}
