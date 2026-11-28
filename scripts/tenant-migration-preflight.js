import Database from "better-sqlite3";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TENANT_OWNED_TABLES } from "../src/tenant-schema.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const dbFile = path.resolve(process.env.DATABASE_FILE || path.join(here, "../data/drivenow.sqlite"));
const tenantTables = TENANT_OWNED_TABLES;

let db;
try {
  db = new Database(dbFile, { readonly: true, fileMustExist: true });
  const tableNames = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name)
  );
  const tenantRegistryExists = tableNames.has("tenants");
  const triggerNames = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map(row => row.name));
  const tenantOwned = new Set(tenantTables);
  const tenant = tenantRegistryExists
    ? db.prepare("SELECT id,slug,status FROM tenants WHERE slug='topavto'").get()
    : null;
  const tenantCount = tenantRegistryExists
    ? db.prepare("SELECT COUNT(*) AS count FROM tenants WHERE status IN ('active','trial')").get().count
    : 0;
  const results = tenantTables.map(table => {
    if (!tableNames.has(table)) {
      return { table, exists: false, rowCount: null, hasTenantId: false, nullTenantRows: null, invalidTenantRows: null };
    }
    const columns = db.pragma(`table_info(${table})`);
    const hasTenantGuards = triggerNames.has(`trg_${table}_tenant_insert`) && triggerNames.has(`trg_${table}_tenant_update`);
    const relationGroups = new Map();
    for (const fk of db.pragma(`foreign_key_list(${table})`)) {
      if (!tenantOwned.has(fk.table) && fk.table !== "users") continue;
      const group = relationGroups.get(fk.id) || [];
      group.push(fk);
      relationGroups.set(fk.id, group);
    }
    const missingTenantRelationGuards = [];
    for (const foreignKeyId of relationGroups.keys()) {
      const base = `trg_${table}_tenant_fk_${foreignKeyId}`;
      if (!triggerNames.has(`${base}_insert`)) missingTenantRelationGuards.push(`${base}_insert`);
      if (!triggerNames.has(`${base}_update`)) missingTenantRelationGuards.push(`${base}_update`);
      if (relationGroups.get(foreignKeyId)?.[0]?.table !== "users" && !triggerNames.has(`${base}_parent_update`)) {
      const parentTable = relationGroups.get(foreignKeyId)?.[0]?.table;
      const parts = relationGroups.get(foreignKeyId) || [];
      const validIdentifiers = parts.every(part => /^[a-z][a-z0-9_]*$/i.test(part.from) && /^[a-z][a-z0-9_]*$/i.test(part.to));
      if (!validIdentifiers || !tableNames.has(parentTable)) {
        missingTenantRelationGuards.push("invalid or missing relation parent: " + base);
        continue;
      }
      if (parentTable !== "users" && !tableNames.has("tenant_memberships") && !tenantOwned.has(parentTable)) {
        missingTenantRelationGuards.push("missing membership registry: " + base);
        continue;
      }
      const parentHasTenant = parentTable === "users" || db.pragma('table_info("' + parentTable + '")').some(column => column.name === "tenant_id");
      if (!parentHasTenant) {
        missingTenantRelationGuards.push("relation parent missing tenant_id: " + parentTable);
        continue;
      }
      if (parentTable === "users" && !tableNames.has("tenant_memberships")) {
        missingTenantRelationGuards.push("missing membership registry: " + base);
        continue;
      }
      const allPresent = parts.map(part => 'child."'+part.from+'" IS NOT NULL').join(" AND ");
      const keyMatch = parts.map(part => 'parent."'+part.to+'"=child."'+part.from+'"').join(" AND ");
      const parentExists = parentTable === "users"
        ? 'EXISTS (SELECT 1 FROM users parent JOIN tenant_memberships tm ON tm.user_id=parent.id WHERE parent.id=child."'+parts[0].from+'" AND tm.tenant_id=child.tenant_id)'
        : 'EXISTS (SELECT 1 FROM "'+parentTable+'" parent WHERE '+keyMatch+' AND parent.tenant_id=child.tenant_id)';
      const mismatchedRows = db.prepare('SELECT COUNT(*) AS count FROM "'+table+'" child WHERE '+allPresent+' AND NOT '+parentExists).get().count;
      if (mismatchedRows > 0) missingTenantRelationGuards.push("cross-tenant relation rows: " + base + " (" + mismatchedRows + ")");
        missingTenantRelationGuards.push(`${base}_parent_update`);
      }
    }
    const tenantIdColumn = columns.find(column => column.name === "tenant_id");
    const hasTenantId = !!tenantIdColumn;
    const tenantIdDefault = tenantIdColumn?.dflt_value ?? null;
    const rowCount = db.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get().count;
    let nullTenantRows = null;
    let invalidTenantRows = null;
    if (hasTenantId) {
      nullTenantRows = db.prepare(`SELECT COUNT(*) AS count FROM "${table}" WHERE tenant_id IS NULL`).get().count;
      invalidTenantRows = tenantRegistryExists
        ? db.prepare(`SELECT COUNT(*) AS count FROM "${table}" t LEFT JOIN tenants n ON n.id=t.tenant_id WHERE t.tenant_id IS NOT NULL AND n.id IS NULL`).get().count
        : null;
    }
    return { table, exists: true, rowCount, hasTenantId, tenantIdDefault, hasTenantGuards, missingTenantRelationGuards, nullTenantRows, invalidTenantRows };
  });
  const usersWithoutMembership = tableNames.has("users") && tableNames.has("tenant_memberships")
    ? db.prepare(`SELECT COUNT(*) AS count FROM users u WHERE NOT EXISTS (SELECT 1 FROM tenant_memberships tm WHERE tm.user_id=u.id)`).get().count
    : null;

  const uniqueKeys = table => tableNames.has(table)
    ? db.prepare(`PRAGMA index_list("${table}")`).all().filter(index => index.unique).map(index =>
        db.prepare(`PRAGMA index_info("${index.name}")`).all().map(row => row.name).join(",")
      )
    : [];
  const tenantUniqueConstraints = {
    profileDocuments: uniqueKeys("profile_documents").includes("tenant_id,user_id,document_type"),
    promoCodes: uniqueKeys("promo_codes").includes("tenant_id,code"),
    extraServices: uniqueKeys("extra_services").includes("tenant_id,code")
  };
  const forbiddenGlobalUniqueConstraints = {
    profileDocuments: uniqueKeys("profile_documents").includes("user_id,document_type"),
    promoCodes: uniqueKeys("promo_codes").includes("code"),
    extraServices: uniqueKeys("extra_services").includes("code")
  };
  const membershipsHaveLoyaltyPoints = tableNames.has("tenant_memberships")
    && db.pragma("table_info(tenant_memberships)").some(column => column.name === "loyalty_points");

  const foreignKeyViolations = db.pragma("foreign_key_check").length;
  const appSettings = tableNames.has("app_settings")
    ? { exists: true, rowCount: db.prepare("SELECT COUNT(*) AS count FROM app_settings").get().count, hasTenantId: db.pragma("table_info(app_settings)").some(column => column.name === "tenant_id"), note: "Global migration markers only; runtime organization settings are stored in tenant_settings. Classify any future key before use." }
    : { exists: false };

  const tenantIdDefaults = results
    .filter(row => row.exists && row.hasTenantId && row.tenantIdDefault !== null)
    .map(row => ({ table: row.table, default: row.tenantIdDefault }));
  const missingTables = results.filter(row => !row.exists).map(row => row.table);
  const missingTenantColumns = results.filter(row => row.exists && !row.hasTenantId).map(row => row.table);
  const nullTenantRows = results.filter(row => row.hasTenantId && row.nullTenantRows > 0).map(row => ({ table: row.table, count: row.nullTenantRows }));
  const invalidTenantRows = results.filter(row => row.hasTenantId && row.invalidTenantRows > 0).map(row => ({ table: row.table, count: row.invalidTenantRows }));
  const missingTenantGuards = results.filter(row => row.exists && !row.hasTenantGuards).map(row => row.table);
  const missingTenantRelationGuards = results.flatMap(row =>
    (row.missingTenantRelationGuards || []).map(trigger => ({ table: row.table, trigger }))
  );
  const report = {
    database: path.basename(dbFile),
    readOnly: true,
    tenantRegistryExists,
    topAvtoTenant: tenant || null,
    activeOrTrialTenantCount: tenantCount,
    tenantIdDefaults,
    usersWithoutMembership,
    foreignKeyViolations,
    tenantTables: results,
    appSettings,
    tenantUniqueConstraints,
    forbiddenGlobalUniqueConstraints,
    membershipsHaveLoyaltyPoints,
    blockers: {
      missingTables,
      missingTenantColumns,
      nullTenantRows,
      invalidTenantRows,
      missingTenantGuards,
      missingTenantRelationGuards,
      missingTopAvtoTenant: !tenant,
      tenantIdDefaultsForMultipleTenants: tenantCount > 1 ? tenantIdDefaults : [],
      usersWithoutMembership: usersWithoutMembership !== null && usersWithoutMembership > 0,
      foreignKeyViolations: foreignKeyViolations > 0,
      missingTenantUniqueConstraints: Object.entries(tenantUniqueConstraints).filter(([,ok])=>!ok).map(([name])=>name),
      forbiddenGlobalUniqueConstraints: Object.entries(forbiddenGlobalUniqueConstraints).filter(([,present])=>present).map(([name])=>name),
      missingMembershipLoyaltyPoints: !membershipsHaveLoyaltyPoints
    }
  };
  console.log(JSON.stringify(report, null, 2));
  if (Object.values(report.blockers).some(value => Array.isArray(value) ? value.length > 0 : value === true)) {
    process.exitCode = 2;
  }
} catch (error) {
  console.error(`Tenant preflight failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  db?.close();
}
