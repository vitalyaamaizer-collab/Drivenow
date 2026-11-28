import test from "node:test";
import assert from "node:assert/strict";
import { selectTenantMembership, resolvePublicTenant, normalizeTenantHostname, hasTenantDomainTxtProof, TenantContextError } from "../src/tenancy.js";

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


const fakeTenantDb = tenants => ({
  prepare(sql) {
    return {
      get: slug => tenants.find(tenant => tenant.slug === slug),
      all: () => tenants
    };
  }
});

test("public signup resolves the sole active tenant without reading a tenant header", () => {
  const tenant = { id: 1, slug: "topavto", name: "TopAvto", status: "active" };
  assert.equal(resolvePublicTenant(fakeTenantDb([tenant]), "topavto.example").slug, "topavto");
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
  const tenant = { id: 2, slug: "rental-two", name: "Rental Two", status: "trial" };
  const fakeDb = {
    prepare(sql) {
      if (sql.includes("FROM tenant_domains")) {
        return { get: host => host === "rent.example.ru" ? tenant : undefined };
      }
      return { get: () => undefined, all: () => [] };
    }
  };
  const context = resolvePublicTenant(fakeDb, "RENT.EXAMPLE.RU");
  assert.equal(context.tenantSlug, "rental-two");
});
