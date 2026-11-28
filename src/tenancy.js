/**
 * Tenant selection is membership-based. A client may select an organization,
 * but can never gain access merely by supplying its slug or ID.
 */
export class TenantContextError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = "TenantContextError";
    this.code = code;
    this.status = status;
  }
}

export function selectTenantMembership(memberships, selector = "") {
  const active = (memberships || []).filter(
    item => item.membershipStatus === "active" && item.tenantStatus === "active"
  );

  if (!active.length) {
    throw new TenantContextError(
      "TENANT_ACCESS_DENIED",
      403,
      "У пользователя нет доступа к активной организации"
    );
  }

  const requested = String(selector || "").trim();
  if (requested) {
    const match = active.find(item => item.tenantSlug === requested);
    if (!match) {
      throw new TenantContextError(
        "TENANT_ACCESS_DENIED",
        403,
        "Нет доступа к выбранной организации"
      );
    }
    return match;
  }

  if (active.length > 1) {
    throw new TenantContextError(
      "TENANT_SELECTION_REQUIRED",
      409,
      "Выберите организацию для продолжения"
    );
  }

  return active[0];
}

export function resolveTenantContext(db, userId, selector = "") {
  const memberships = db.prepare(`
    SELECT
      t.id AS tenantId,
      t.slug AS tenantSlug,
      t.name AS tenantName,
      t.status AS tenantStatus,
      tm.tenant_role AS tenantRole,
      tm.status AS membershipStatus
    FROM tenant_memberships tm
    JOIN tenants t ON t.id = tm.tenant_id
    WHERE tm.user_id = ?
      AND tm.status = 'active'
      AND t.status = 'active'
    ORDER BY t.id
  `).all(userId);

  return selectTenantMembership(memberships, selector);
}
