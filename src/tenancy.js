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
    item => item.membershipStatus === "active" && ["active", "trial"].includes(item.tenantStatus)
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
      AND t.status IN ('active','trial')
    ORDER BY t.id
  `).all(userId);

  return selectTenantMembership(memberships, selector);
}


/**
 * Resolve the public signup tenant from the request host, never from a
 * user-controlled tenant header/body field. When several public tenants exist,
 * an explicit host-to-slug allowlist is mandatory.
 */
const publicTenantContext = tenant => ({...tenant,tenantId:tenant.id,tenantSlug:tenant.slug,tenantName:tenant.name,tenantStatus:tenant.status});

export function resolvePublicTenant(db, hostname, domainMapJson = process.env.TENANT_DOMAIN_MAP || "") {
  const host = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  if (!host) {
    throw new TenantContextError("TENANT_HOST_REQUIRED", 400, "Не удалось определить адрес автопроката");
  }

  let domainMap = {};
  if (String(domainMapJson || "").trim()) {
    try {
      domainMap = JSON.parse(domainMapJson);
    } catch {
      throw new TenantContextError("TENANT_ROUTING_MISCONFIGURED", 503, "Настройки адресов автопрокатов временно недоступны");
    }
    if (!domainMap || Array.isArray(domainMap) || typeof domainMap !== "object") {
      throw new TenantContextError("TENANT_ROUTING_MISCONFIGURED", 503, "Настройки адресов автопрокатов временно недоступны");
    }
    const normalized = Object.fromEntries(
      Object.entries(domainMap).map(([domain, slug]) => [
        String(domain).trim().toLowerCase().replace(/\.$/, ""),
        String(slug).trim().toLowerCase()
      ])
    );
    const slug = normalized[host];
    if (!slug) {
      throw new TenantContextError("TENANT_NOT_FOUND", 404, "Автопрокат по этому адресу не найден");
    }
    const tenant = db.prepare("SELECT id,slug,name,status FROM tenants WHERE slug=? AND status IN ('active','trial')").get(slug);
    if (!tenant || !["active", "trial"].includes(tenant.status)) {
      throw new TenantContextError("TENANT_NOT_FOUND", 404, "Автопрокат по этому адресу не найден");
    }
    return publicTenantContext(tenant);
  }

  // Safe legacy mode: only one public tenant exists, so host spoofing cannot
  // select a different organization. Multi-tenant signup fails closed.
  const tenants = db.prepare("SELECT id,slug,name,status FROM tenants WHERE status IN ('active','trial') ORDER BY id").all().filter(tenant => ["active", "trial"].includes(tenant.status));
  if (tenants.length === 1) return publicTenantContext(tenants[0]);
  throw new TenantContextError(
    "TENANT_DOMAIN_MAPPING_REQUIRED",
    503,
    "Регистрация по этому адресу пока не настроена"
  );
}
