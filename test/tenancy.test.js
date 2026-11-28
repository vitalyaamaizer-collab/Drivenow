import test from "node:test";
import assert from "node:assert/strict";
import { selectTenantMembership, TenantContextError } from "../src/tenancy.js";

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
