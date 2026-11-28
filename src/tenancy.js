/**
 * Tenant selection is membership-based. A client may select an organization,
 * but can never gain access merely by supplying its slug or ID.
 */
import { domainToASCII } from "node:url";

export function normalizeTenantHostname(value) {
  const raw = String(value || "").trim().toLowerCase().replace(/\.$/, "");
  if (!raw || raw.length > 253 || raw.includes("://") || raw.includes("/") || raw.includes(":")) return "";
  const hostname = domainToASCII(raw);
  if (!hostname || hostname.length > 253 || !hostname.includes(".")) return "";
  const labels = hostname.split(".");
  if (labels.some(label => !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) return "";
  if (/^\d+(?:\.\d+){3}$/.test(hostname)) return "";
  return hostname;
}

export function hasTenantDomainTxtProof(records, token) {
  return (records || []).some(chunks => Array.isArray(chunks) && chunks.join("") === String(token || ""));
}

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
  const rawHost = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  if (!rawHost) {
    throw new TenantContextError("TENANT_HOST_REQUIRED", 400, "Не удалось определить адрес автопроката");
  }
  const host = normalizeTenantHostname(rawHost) || (["development", "test"].includes(process.env.NODE_ENV) && ["localhost", "127.0.0.1", "::1"].includes(rawHost) ? rawHost : "");
  if (!host) {
    throw new TenantContextError("TENANT_HOST_REQUIRED", 400, "Не удалось определить корректный адрес автопроката");
  }

  // A registered domain is unavailable until DNS ownership is verified.
  if (host) {
    const registeredDomain = db.prepare(`
      SELECT t.id,t.slug,t.name,t.status,d.status AS domainStatus
      FROM tenant_domains d JOIN tenants t ON t.id=d.tenant_id
      WHERE d.hostname=? COLLATE NOCASE
    `).get(host);
    if (registeredDomain) {
      if (registeredDomain.domainStatus !== "active" || !["active","trial"].includes(registeredDomain.status)) {
        throw new TenantContextError("TENANT_DOMAIN_NOT_ACTIVE",503,"Адрес автопроката ещё не подтверждён или временно отключён");
      }
      return publicTenantContext(registeredDomain);
    }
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
      Object.entries(domainMap)
        .map(([domain, slug]) => [normalizeTenantHostname(domain), String(slug).trim().toLowerCase()])
        .filter(([domain]) => !!domain)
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
