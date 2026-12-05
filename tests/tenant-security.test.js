import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import {
  normalizeTenantHostname,
  hasTenantDomainTxtProof,
  selectTenantMembership,
  resolveTenantContext,
  TenantContextError
} from "../src/tenancy.js";
import { createPrivateFileResolver, createPrivateFileTargetResolver } from "../src/private-file.js";
import { classifyTenantTables, TENANT_GLOBAL_TABLES } from "../src/tenant-readiness.js";
import { TENANT_OWNED_TABLES } from "../src/tenant-schema.js";

test("tenant selection only accepts active memberships in active or trial tenants", () => {
  const memberships = [
    { tenantId: 1, tenantSlug: "topavto", tenantStatus: "active", membershipStatus: "active", tenantRole: "owner" },
    { tenantId: 2, tenantSlug: "rental-two", tenantStatus: "trial", membershipStatus: "active", tenantRole: "manager" },
    { tenantId: 3, tenantSlug: "suspended-member", tenantStatus: "active", membershipStatus: "suspended", tenantRole: "owner" },
    { tenantId: 4, tenantSlug: "suspended-tenant", tenantStatus: "suspended", membershipStatus: "active", tenantRole: "owner" }
  ];
  assert.throws(() => selectTenantMembership(memberships), error =>
    error instanceof TenantContextError && error.status === 409 && error.code === "TENANT_SELECTION_REQUIRED"
  );
  assert.equal(selectTenantMembership(memberships, "rental-two").tenantId, 2);
  assert.throws(() => selectTenantMembership(memberships, "suspended-member"), error =>
    error instanceof TenantContextError && error.status === 403
  );
  assert.throws(() => selectTenantMembership(memberships, "suspended-tenant"), error =>
    error instanceof TenantContextError && error.status === 403
  );
  assert.throws(() => selectTenantMembership(memberships, "not-a-member"), error =>
    error instanceof TenantContextError && error.status === 403
  );
});

test("database tenant resolver cannot select an organization without membership", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE tenants(id INTEGER PRIMARY KEY, slug TEXT, name TEXT, status TEXT);
      CREATE TABLE tenant_memberships(id INTEGER PRIMARY KEY, tenant_id INTEGER, user_id INTEGER, tenant_role TEXT, status TEXT);
      INSERT INTO tenants VALUES(1,'topavto','TopAvto','active'),(2,'other','Other Rental','trial');
      INSERT INTO tenant_memberships VALUES(1,1,7,'owner','active'),(2,2,8,'manager','active');
    `);
    assert.equal(resolveTenantContext(db, 7, "topavto").tenantId, 1);
    assert.throws(() => resolveTenantContext(db, 7, "other"), error =>
      error instanceof TenantContextError && error.status === 403 && error.code === "TENANT_ACCESS_DENIED"
    );
    assert.throws(() => resolveTenantContext(db, 7, "topavto;other"), error =>
      error instanceof TenantContextError && error.status === 403
    );
  } finally {
    db.close();
  }
});

test("tenant hostname normalization rejects ports, paths, malformed and IP hosts", () => {
  assert.equal(normalizeTenantHostname("Rent.Example.RU."), "rent.example.ru");
  assert.equal(normalizeTenantHostname("xn--e1afmkfd.example"), "xn--e1afmkfd.example");
  for (const host of ["", "https://rent.example.ru", "rent.example.ru:443", "rent.example.ru/path", "127.0.0.1", "bad..example.ru", "-bad.example.ru"]) {
    assert.equal(normalizeTenantHostname(host), "", host);
  }
});

test("DNS domain proof requires an exact TXT token after chunk concatenation", () => {
  assert.equal(hasTenantDomainTxtProof([["abc", "def"], ["wrong"]], "abcdef"), true);
  assert.equal(hasTenantDomainTxtProof([["abc"], ["abcdef-extra"]], "abcdef"), false);
  assert.equal(hasTenantDomainTxtProof([], "abcdef"), false);
});

test("tenant schema classification catches newly added unowned tables", () => {
  assert.ok(TENANT_OWNED_TABLES.includes("tenant_domains"));
  assert.ok(TENANT_GLOBAL_TABLES.includes("app_settings"));
  assert.deepEqual(classifyTenantTables(["users", "cars", "tenant_domains", "app_settings", "new_customer_exports", "sqlite_sequence"]), ["new_customer_exports"]);
});

test("private file resolver blocks traversal, nested paths and symlinks", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "topavto-private-files-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "topavto-outside-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  const safeFile = path.join(root, "safe.pdf");
  const secretFile = path.join(outside, "secret.pdf");
  await writeFile(safeFile, "%PDF-1.4 safe");
  await writeFile(secretFile, "%PDF-1.4 secret");
  await mkdir(path.join(root, "nested"));
  await writeFile(path.join(root, "nested", "hidden.pdf"), "%PDF-1.4 nested");
  await symlink(secretFile, path.join(root, "linked.pdf"));
  const resolve = createPrivateFileResolver(root);
  const target = createPrivateFileTargetResolver(root);
  assert.equal(resolve("safe.pdf"), safeFile);
  assert.equal(resolve("../secret.pdf"), null);
  assert.equal(resolve("nested/hidden.pdf"), null);
  assert.equal(resolve("linked.pdf"), null);
  assert.equal(resolve("missing.pdf"), null);
  assert.equal(target("new-upload.pdf"), path.join(root, "new-upload.pdf"));
  assert.equal(target("safe.pdf"), null);
  assert.equal(target("linked.pdf"), null);
  assert.equal(target("../outside.pdf"), null);
});
