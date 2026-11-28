import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { selectTenantMembership, resolveTenantContext, resolvePublicTenant, normalizeTenantHostname, hasTenantDomainTxtProof, TenantContextError } from "../src/tenancy.js";

const membership = (tenantSlug, overrides = {}) => ({
  tenantId: tenantSlug === "topavto" ? 1 : 2,
  tenantSlug,
  tenantName: tenantSlug,
  tenantStatus: "active",
  tenantRole: "owner",
  membershipStatus: "active",
  ...overrides
});

test("selects the only active tenant without trusting client input", () => {
  const selected = selectTenantMembership([membership("topavto")]);
  assert.equal(selected.tenantSlug, "topavto");
});

test("allows explicit selection only when an active membership exists", () => {
  const selected = selectTenantMembership(
    [membership("topavto"), membership("rental-two")],
    "rental-two"
  );
  assert.equal(selected.tenantSlug, "rental-two");
});

test("rejects a tenant slug without membership", () => {
  assert.throws(
    () => selectTenantMembership([membership("topavto")], "other-company"),
    error => error instanceof TenantContextError &&
      error.code === "TENANT_ACCESS_DENIED" && error.status === 403
  );
});

test("requires explicit selection when user belongs to multiple tenants", () => {
  assert.throws(
    () => selectTenantMembership([membership("topavto"), membership("rental-two")]),
    error => error instanceof TenantContextError &&
      error.code === "TENANT_SELECTION_REQUIRED" && error.status === 409
  );
});

test("ignores suspended memberships and tenants", () => {
  assert.throws(
    () => selectTenantMembership([
      membership("suspended-membership", { membershipStatus: "suspended" }),
      membership("suspended-tenant", { tenantStatus: "suspended" })
    ]),
    error => error instanceof TenantContextError && error.status === 403
  );
});


const fakeTenantDb = (tenants, domains = []) => ({
  prepare(sql) {
    return {
      get: value => {
        if (sql.includes("tenant_domains")) {
          const domain = domains.find(item => item.hostname.toLowerCase() === String(value).toLowerCase());
          const tenant = domain && tenants.find(item => item.id === domain.tenant_id);
          return tenant ? {...tenant,domainStatus:domain.status} : undefined;
        }
        return tenants.find(tenant => tenant.slug === value);
      },
      all: () => tenants
    };
  }
});

test("public signup resolves the sole active tenant without reading a tenant header", () => {
  const tenant = { id: 1, slug: "topavto", name: "TopAvto", status: "active" };
  assert.equal(resolvePublicTenant(fakeTenantDb([tenant]), "topavto.example").slug, "topavto");
  const originalNodeEnv=process.env.NODE_ENV;
  process.env.NODE_ENV="production";
  try { assert.throws(() => resolvePublicTenant(fakeTenantDb([tenant]), ""), error => error instanceof TenantContextError && error.status === 400); }
  finally { if(originalNodeEnv===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=originalNodeEnv; }
  const context = resolvePublicTenant(fakeTenantDb([tenant]), "topavto.example");
  assert.deepEqual({tenantId:context.tenantId,tenantSlug:context.tenantSlug,tenantName:context.tenantName,tenantStatus:context.tenantStatus},{tenantId:1,tenantSlug:"topavto",tenantName:"TopAvto",tenantStatus:"active"});
});

test("public signup fails closed when multiple tenants exist without a domain map", () => {
  const db = fakeTenantDb([
    { id: 1, slug: "topavto", name: "TopAvto", status: "active" },
    { id: 2, slug: "rental-two", name: "Rental Two", status: "trial" }
  ]);
  assert.throws(
    () => resolvePublicTenant(db, "topavto.example", ""),
    error => error instanceof TenantContextError &&
      error.code === "TENANT_DOMAIN_MAPPING_REQUIRED" && error.status === 503
  );
});

test("public signup resolves only an explicitly mapped host", () => {
  const db = fakeTenantDb([
    { id: 1, slug: "topavto", name: "TopAvto", status: "active" },
    { id: 2, slug: "rental-two", name: "Rental Two", status: "trial" }
  ]);
  const tenant = resolvePublicTenant(
    db,
    "WWW.RENTAL-TWO.EXAMPLE.",
    JSON.stringify({ "www.rental-two.example": "rental-two" })
  );
  assert.equal(tenant.slug, "rental-two");
  const idnTenant=resolvePublicTenant(db,"xn--80aald4bq.xn--p1ai",JSON.stringify({"аренда.рф":"rental-two"}));
  assert.equal(idnTenant.slug,"rental-two");
});

test("public signup rejects hosts missing from the configured domain map", () => {
  const db = fakeTenantDb([
    { id: 1, slug: "topavto", name: "TopAvto", status: "active" },
    { id: 2, slug: "rental-two", name: "Rental Two", status: "trial" }
  ]);
  assert.throws(
    () => resolvePublicTenant(db, "attacker.example", JSON.stringify({ "topavto.example": "topavto" })),
    error => error instanceof TenantContextError &&
      error.code === "TENANT_NOT_FOUND" && error.status === 404
  );
});

test("public signup never routes to suspended tenants", () => {
  const db = fakeTenantDb([
    { id: 1, slug: "topavto", name: "TopAvto", status: "suspended" }
  ]);
  assert.throws(
    () => resolvePublicTenant(db, "topavto.example", JSON.stringify({ "topavto.example": "topavto" })),
    error => error instanceof TenantContextError && error.status === 404
  );
});

test("public signup rejects malformed domain routing configuration", () => {
  assert.throws(
    () => resolvePublicTenant(fakeTenantDb([]), "topavto.example", "{broken"),
    error => error instanceof TenantContextError &&
      error.code === "TENANT_ROUTING_MISCONFIGURED" && error.status === 503
  );
});


test("allows active memberships in a trial tenant", () => {
  const selected = selectTenantMembership([
    membership("trial-company", { tenantId: 3, tenantStatus: "trial" })
  ]);
  assert.equal(selected.tenantSlug, "trial-company");
});

test("normalizes a trailing DNS dot in a mapped hostname", () => {
  const db = fakeTenantDb([
    { id: 2, slug: "rental-two", name: "Rental Two", status: "trial" }
  ]);
  const tenant = resolvePublicTenant(
    db,
    "RENTAL-TWO.EXAMPLE.",
    JSON.stringify({ "rental-two.example": "rental-two" })
  );
  assert.equal(tenant.slug, "rental-two");
});


test("normalizes valid hostnames and rejects URL fragments, ports and IP addresses", () => {
  assert.equal(normalizeTenantHostname(" WWW.Example.RU. "), "www.example.ru");
  assert.equal(normalizeTenantHostname("пример.рф"), "xn--e1afmkfd.xn--p1ai");
  assert.equal(normalizeTenantHostname("https://example.ru"), "");
  assert.equal(normalizeTenantHostname("example.ru:443"), "");
  assert.equal(normalizeTenantHostname("127.0.0.1"), "");
  assert.equal(normalizeTenantHostname("-bad.example"), "");
});

test("accepts only an exact DNS TXT verification token", () => {
  assert.equal(hasTenantDomainTxtProof([["topavto-", "token"]], "topavto-token"), true);
  assert.equal(hasTenantDomainTxtProof([["topavto-token-extra"]], "topavto-token"), false);
  assert.equal(hasTenantDomainTxtProof([["wrong-token"]], "topavto-token"), false);
  assert.equal(hasTenantDomainTxtProof([], "topavto-token"), false);
});

test("resolves a tenant only through an active verified domain record", () => {
  const tenant = { id: 2, slug: "rental-two", name: "Rental Two", status: "trial", domainStatus: "active" };
  const fakeDb = {
    prepare(sql) {
      if (sql.includes("FROM tenant_domains")) {
        return { get: host => host === "rent.example.ru" ? {...tenant,domainStatus:"active"} : undefined };
      }
      return { get: () => undefined, all: () => [] };
    }
  };
  const context = resolvePublicTenant(fakeDb, "RENT.EXAMPLE.RU");
  assert.equal(context.tenantSlug, "rental-two");
});


test("normalizes valid internationalized hostnames and rejects URL fragments, ports and IPs", () => {
  assert.equal(normalizeTenantHostname(" WWW.Example.COM. "), "www.example.com");
  assert.equal(normalizeTenantHostname("аренда.рф"), "xn--80aald4bq.xn--p1ai");
  for (const invalid of ["", "localhost", "https://example.com", "example.com/path", "example.com:443", "127.0.0.1", "*.example.com"]) {
    assert.equal(normalizeTenantHostname(invalid), "", "should reject "+invalid);
  }
});

test("validates a DNS TXT proof even when DNS splits the value into chunks", () => {
  assert.equal(hasTenantDomainTxtProof([["topavto-", "token-123"]], "topavto-token-123"), true);
  assert.equal(hasTenantDomainTxtProof([["wrong-token"]], "topavto-token-123"), false);
  assert.equal(hasTenantDomainTxtProof([], "topavto-token-123"), false);
});

test("verified tenant domains take precedence over the legacy environment map", () => {
  const tenants = [
    { id: 1, slug: "topavto", name: "TopAvto", status: "active" },
    { id: 2, slug: "rental-two", name: "Rental Two", status: "trial" }
  ];
  const db = fakeTenantDb(tenants, [{tenant_id:2,hostname:"rent.example.ru",status:"active"}]);
  const tenant = resolvePublicTenant(db, "RENT.EXAMPLE.RU.", JSON.stringify({"topavto.example.ru":"topavto"}));
  assert.equal(tenant.slug, "rental-two");
});

test("pending and suspended-tenant domains are not routable", () => {
  const tenants = [
    { id: 1, slug: "topavto", name: "TopAvto", status: "active" },
    { id: 2, slug: "rental-two", name: "Rental Two", status: "suspended" }
  ];
  const pendingDb = fakeTenantDb(tenants, [{tenant_id:1,hostname:"pending.example.ru",status:"pending"}]);
  assert.throws(() => resolvePublicTenant(pendingDb, "pending.example.ru", ""), error => error instanceof TenantContextError && error.status === 503);
  const suspendedDb = fakeTenantDb(tenants, [{tenant_id:2,hostname:"suspended.example.ru",status:"active"}]);
  assert.throws(() => resolvePublicTenant(suspendedDb, "suspended.example.ru", ""), error => error instanceof TenantContextError && error.status === 503);
});


test("database tenant context is derived only from active membership rows", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE tenants (
        id INTEGER PRIMARY KEY,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE tenant_memberships (
        tenant_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        tenant_role TEXT NOT NULL,
        status TEXT NOT NULL
      );
      INSERT INTO tenants(id,slug,name,status) VALUES
        (1,'topavto','TopAvto','active'),
        (2,'rental-two','Rental Two','trial'),
        (3,'suspended','Suspended','suspended');
      INSERT INTO tenant_memberships(tenant_id,user_id,tenant_role,status) VALUES
        (1,41,'owner','active'),
        (2,41,'manager','active'),
        (3,41,'owner','active'),
        (2,42,'owner','suspended');
    `);

    assert.equal(resolveTenantContext(db, 41, "rental-two").tenantRole, "manager");
    assert.equal(resolveTenantContext(db, 41, "topavto").tenantId, 1);
    assert.throws(
      () => resolveTenantContext(db, 41, "suspended"),
      error => error instanceof TenantContextError && error.code === "TENANT_ACCESS_DENIED"
    );
    assert.throws(
      () => resolveTenantContext(db, 42, "rental-two"),
      error => error instanceof TenantContextError && error.code === "TENANT_ACCESS_DENIED"
    );
    assert.throws(
      () => resolveTenantContext(db, 41),
      error => error instanceof TenantContextError && error.code === "TENANT_SELECTION_REQUIRED"
    );
  } finally {
    db.close();
  }
});
