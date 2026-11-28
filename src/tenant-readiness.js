import { TENANT_OWNED_TABLES } from "./tenant-schema.js";

/**
 * Read-only gate used before exposing a second organization to customer traffic.
 * It mirrors the critical isolation checks from scripts/tenant-migration-preflight.js.
 */
export function getTenantIsolationBlockers(db) {
  const blockers = [];
  const tableNames = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const triggerNames = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map(row => row.name));
  const tenantOwned = new Set(TENANT_OWNED_TABLES);

  for (const table of TENANT_OWNED_TABLES) {
    if (!tableNames.has(table)) {
      blockers.push("missing table: " + table);
      continue;
    }
    const columns = db.pragma('table_info("' + table + '")');
    const tenantIdColumn = columns.find(column => column.name === "tenant_id");
    if (!tenantIdColumn) {
      blockers.push("missing tenant_id: " + table);
      continue;
    }
    if (tenantIdColumn.dflt_value !== null) blockers.push("tenant_id default: " + table);
    if (!triggerNames.has("trg_" + table + "_tenant_insert")) blockers.push("missing tenant insert guard: " + table);
    if (!triggerNames.has("trg_" + table + "_tenant_update")) blockers.push("missing tenant update guard: " + table);

    const nullRows = db.prepare('SELECT COUNT(*) AS count FROM "' + table + '" WHERE tenant_id IS NULL').get().count;
    if (nullRows > 0) blockers.push("null tenant_id rows: " + table + " (" + nullRows + ")");
    const invalidRows = tableNames.has("tenants")
      ? db.prepare('SELECT COUNT(*) AS count FROM "' + table + '" t LEFT JOIN tenants n ON n.id=t.tenant_id WHERE t.tenant_id IS NOT NULL AND n.id IS NULL').get().count
      : 0;
    if (invalidRows > 0) blockers.push("invalid tenant_id rows: " + table + " (" + invalidRows + ")");

    const relationGroups = new Map();
    for (const foreignKey of db.pragma('foreign_key_list("' + table + '")')) {
      if (!tenantOwned.has(foreignKey.table) && foreignKey.table !== "users") continue;
      const group = relationGroups.get(foreignKey.id) || [];
      group.push(foreignKey);
      relationGroups.set(foreignKey.id, group);
    }
    for (const [foreignKeyId, group] of relationGroups) {
      const base = "trg_" + table + "_tenant_fk_" + foreignKeyId;
      if (!triggerNames.has(base + "_insert")) blockers.push("missing relation insert guard: " + table + " #" + foreignKeyId);
      if (!triggerNames.has(base + "_update")) blockers.push("missing relation update guard: " + table + " #" + foreignKeyId);
      if (group[0]?.table !== "users" && !triggerNames.has(base + "_parent_update")) blockers.push("missing parent update guard: " + table + " #" + foreignKeyId);

      const parentTable = group[0]?.table;
      const validIdentifiers = group.every(part => /^[a-z][a-z0-9_]*$/i.test(part.from) && /^[a-z][a-z0-9_]*$/i.test(part.to));
      if (!validIdentifiers || !tableNames.has(parentTable)) {
        blockers.push("invalid or missing relation parent: " + table + " #" + foreignKeyId);
        continue;
      }
      if (parentTable !== "users" && !db.pragma('table_info("' + parentTable + '")').some(column => column.name === "tenant_id")) {
        blockers.push("relation parent missing tenant_id: " + parentTable);
        continue;
      }
      if (parentTable === "users" && !tableNames.has("tenant_memberships")) {
        blockers.push("missing membership registry for relation: " + table + " #" + foreignKeyId);
        continue;
      }
      const allPresent = group.map(part => 'child."' + part.from + '" IS NOT NULL').join(" AND ");
      const keyMatch = group.map(part => 'parent."' + part.to + '"=child."' + part.from + '"').join(" AND ");
      const parentExists = parentTable === "users"
        ? 'EXISTS (SELECT 1 FROM users parent JOIN tenant_memberships tm ON tm.user_id=parent.id WHERE parent.id=child."' + group[0].from + '" AND tm.tenant_id=child.tenant_id)'
        : 'EXISTS (SELECT 1 FROM "' + parentTable + '" parent WHERE ' + keyMatch + ' AND parent.tenant_id=child.tenant_id)';
      const mismatchedRows = db.prepare('SELECT COUNT(*) AS count FROM "' + table + '" child WHERE ' + allPresent + ' AND NOT ' + parentExists).get().count;
      if (mismatchedRows > 0) blockers.push("cross-tenant relation rows: " + table + " #" + foreignKeyId + " (" + mismatchedRows + ")");

      const parentTable = group[0]?.table;
      const validIdentifiers = group.every(part => /^[a-z][a-z0-9_]*$/i.test(part.from) && /^[a-z][a-z0-9_]*$/i.test(part.to));
      if (!validIdentifiers || !tableNames.has(parentTable)) {
        blockers.push("invalid or missing relation parent: " + table + " #" + foreignKeyId);
        continue;
      }
      if (parentTable !== "users" && !db.pragma('table_info("' + parentTable + '")').some(column => column.name === "tenant_id")) {
        blockers.push("relation parent missing tenant_id: " + parentTable);
        continue;
      }
      if (parentTable === "users" && !tableNames.has("tenant_memberships")) {
        blockers.push("missing membership registry for relation: " + table + " #" + foreignKeyId);
        continue;
      }
      const allPresent = group.map(part => 'child."'+part.from+'" IS NOT NULL').join(" AND ");
      const keyMatch = group.map(part => 'parent."'+part.to+'"=child."'+part.from+'"').join(" AND ");
      const parentExists = parentTable === "users"
        ? 'EXISTS (SELECT 1 FROM users parent JOIN tenant_memberships tm ON tm.user_id=parent.id WHERE parent.id=child."'+group[0].from+'" AND tm.tenant_id=child.tenant_id)'
        : 'EXISTS (SELECT 1 FROM "'+parentTable+'" parent WHERE '+keyMatch+' AND parent.tenant_id=child.tenant_id)';
      const mismatchedRows = db.prepare('SELECT COUNT(*) AS count FROM "'+table+'" child WHERE '+allPresent+' AND NOT '+parentExists).get().count;
      if (mismatchedRows > 0) blockers.push("cross-tenant relation rows: " + table + " #" + foreignKeyId + " (" + mismatchedRows + ")");
    }
  }

  if (!tableNames.has("tenants")) blockers.push("missing tenant registry");
  if (tableNames.has("tenants") && !db.prepare("SELECT 1 FROM tenants WHERE slug='topavto'").get()) blockers.push("missing TopAvto tenant");
  if (!tableNames.has("tenant_domains")) blockers.push("missing tenant domain registry");
  if (!tableNames.has("platform_admins")) blockers.push("missing platform operator registry");

  const foreignKeyViolations = db.pragma("foreign_key_check").length;
  if (foreignKeyViolations > 0) blockers.push("foreign key violations: " + foreignKeyViolations);

  const usersWithoutMembership = tableNames.has("users") && tableNames.has("tenant_memberships")
    ? db.prepare("SELECT COUNT(*) AS count FROM users u WHERE NOT EXISTS (SELECT 1 FROM tenant_memberships tm WHERE tm.user_id=u.id)").get().count
    : 0;
  if (usersWithoutMembership > 0) blockers.push("users without tenant membership: " + usersWithoutMembership);

  const uniqueKeys = table => tableNames.has(table)
    ? db.prepare('PRAGMA index_list("' + table + '")').all().filter(index => index.unique).map(index =>
        db.prepare('PRAGMA index_info("' + index.name + '")').all().map(row => row.name).join(",")
      )
    : [];
  const expectedUnique = [
    ["profile_documents", "tenant_id,user_id,document_type"],
    ["promo_codes", "tenant_id,code"],
    ["extra_services", "tenant_id,code"]
  ];
  for (const [table, key] of expectedUnique) {
    if (!uniqueKeys(table).includes(key)) blockers.push("missing tenant unique constraint: " + table + " (" + key + ")");
  }
  const forbiddenUnique = [
    ["profile_documents", "user_id,document_type"],
    ["promo_codes", "code"],
    ["extra_services", "code"]
  ];
  for (const [table, key] of forbiddenUnique) {
    if (uniqueKeys(table).includes(key)) blockers.push("global unique constraint remains: " + table + " (" + key + ")");
  }

  if (!tableNames.has("tenant_memberships") || !db.pragma("table_info(tenant_memberships)").some(column => column.name === "loyalty_points")) {
    blockers.push("tenant_memberships.loyalty_points missing");
  }
  // Keep the second-tenant gate closed until these cross-cutting paths have
  // tenant-aware implementations and have passed independent review.
  blockers.push(
    "tenant-scoped backup and restore not implemented",
    "tenant-scoped exports not implemented",
    "per-tenant notification provider configuration not complete",
    "private file access tenant isolation audit not signed off",
    "background jobs and payment webhooks tenant isolation audit not signed off",
    "full tenant route SQL isolation audit not signed off"
  );
  return [...new Set(blockers)];
}
