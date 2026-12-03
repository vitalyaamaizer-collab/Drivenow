import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = fs.readFileSync(path.join(here, "../src/server.js"), "utf8");
const privateFile = fs.readFileSync(path.join(here, "../src/private-file.js"), "utf8");
const adminClient = fs.readFileSync(path.join(here, "../public/js/admin.js"), "utf8");
const operationsClient = fs.readFileSync(path.join(here, "../public/js/operations.js"), "utf8");
const platformPage = fs.readFileSync(path.join(here, "../public/platform.html"), "utf8");
const platformClient = fs.readFileSync(path.join(here, "../public/js/platform.js"), "utf8");
const platformStyles = fs.readFileSync(path.join(here, "../public/css/platform.css"), "utf8");

function section(start, end) {
  const from = server.indexOf(start);
  assert.notEqual(from, -1, `missing route marker: ${start}`);
  const to = server.indexOf(end, from);
  assert.notEqual(to, -1, `missing route end marker: ${end}`);
  return server.slice(from, to);
}

test("public catalog and availability resolve and filter the public tenant", () => {
  const catalog = section('app.get("/api/cars"', 'app.get("/api/loyalty"');
  assert.match(catalog, /publicTenantContext/);
  assert.match(catalog, /cars WHERE tenant_id=\?/);
  assert.match(catalog, /bookings WHERE tenant_id=\?/);
  assert.match(catalog, /vehicle_maintenance WHERE tenant_id=\?/);
});

test("booking creation binds the tenant to parent and child records", () => {
  const route = section('app.post("/api/bookings"', "const extensionQuote=");
  assert.match(route, /cars WHERE id=\? AND tenant_id=\?/);
  assert.match(route, /INSERT INTO bookings\(tenant_id,/);
  assert.match(route, /INSERT INTO booking_status_history\(tenant_id,/);
  assert.match(route, /INSERT INTO booking_extras\(tenant_id,/);
  assert.match(route, /INSERT INTO documents\(tenant_id,/);
});

test("customer booking lists and document access are tenant-scoped", () => {
  const list = section('app.get("/api/bookings"', 'app.patch("/api/bookings/:id/cancel"');
  assert.match(list, /b\.tenant_id=\?/);
  assert.match(list, /cr\.tenant_id=b\.tenant_id AND cr\.booking_id=b\.id/);
  const documents = section('app.post("/api/bookings/:id/documents"', 'app.get("/api/admin/settings/document-verification"');
  assert.match(documents, /bookings WHERE id=\? AND tenant_id=\?/);
  assert.match(documents, /documents WHERE tenant_id=\?/);
});

test("admin fleet and booking review routes are tenant-scoped", () => {
  const fleet = section('app.get("/api/admin/cars"', 'app.get("/api/admin/customers"');
  assert.match(fleet, /cars WHERE tenant_id=\?/);
  assert.match(fleet, /INSERT INTO cars\(tenant_id,/);
  assert.match(fleet, /UPDATE cars SET[\s\S]*tenant_id=\?/);
  const bookings = section('app.get("/api/admin/bookings"', '// Stage 4: administration API');
  assert.match(bookings, /b\.tenant_id=\?/);
  assert.match(bookings, /bookings WHERE id=\? AND tenant_id=\?/);
  assert.match(bookings, /booking_status_history\(tenant_id,/);
});

test("customer CRM is based on current-tenant memberships and records", () => {
  const crm = section('app.get("/api/admin/customers"', 'app.post("/api/admin/customers/:id/offer"');
  assert.match(crm, /tenant_memberships tm ON tm\.user_id=u\.id AND tm\.tenant_id=\?/);
  assert.match(crm, /bookings b ON b\.user_id=u\.id AND b\.tenant_id=tm\.tenant_id/);
  assert.match(crm, /customer_notes\(tenant_id,/);
});

test("background booking reminders carry each booking's tenant", () => {
  const worker = section("const dispatchBookingReminders=", "const notifyAdmin=");
  assert.match(worker, /b\.tenant_id tenantId/);
  assert.match(worker, /JOIN tenants t ON t\.id=b\.tenant_id/);
  assert.match(worker, /row\.tenantName/);
  assert.match(worker, /booking_reminders\(tenant_id,/);
  assert.match(worker, /notify\([\s\S]*row\.tenantId\)/);
});


test("finance endpoints and exports are scoped to the current tenant", () => {
  const finance = section('app.get("/api/admin/finance-summary"', 'const vehicleDocumentOut=');
  assert.match(finance, /payments WHERE tenant_id=\?/);
  assert.match(finance, /payment_refunds WHERE tenant_id=\?/);
  assert.match(finance, /booking_deposits WHERE tenant_id=\?/);
  assert.match(finance, /payments p[\s\S]*p\.tenant_id=\?/);
  assert.match(finance, /vehicle_expenses e[\s\S]*e\.tenant_id=\?/);
  const audit = section('app.get("/api/admin/audit"', 'const getLoyaltySettings=');
  assert.match(audit, /a\.tenant_id=\?/);
  const auditExport = section('app.get("/api/admin/audit/export"', 'app.get("/api/admin/staff"');
  assert.match(auditExport, /auth,admin/);
  assert.match(auditExport, /a\.tenant_id=\?/);
  assert.match(auditExport, /LIMIT 5000/);

  const financeExport = section('app.get("/api/admin/finance-export/:type"', 'const vehicleDocumentOut=');
  assert.match(financeExport, /auth,financeAccess/);
  assert.match(financeExport, /payments p[\s\S]*p\.tenant_id=\?/);
  assert.match(financeExport, /payment_refunds r[\s\S]*r\.tenant_id=p\.tenant_id/);
  assert.match(financeExport, /booking_deposits d[\s\S]*d\.tenant_id=\?/);
  assert.match(financeExport, /vehicle_expenses e[\s\S]*e\.tenant_id=\?/);
  assert.match(financeExport, /vehicle_maintenance m[\s\S]*m\.tenant_id=\?/);
  assert.match(financeExport, /fleetUtilizationForPeriod\(from,to,req\.tenant\.tenantId\)/);
});

test("vehicle inspection, photo and odometer routes enforce tenant ownership", () => {
  const operations = section('app.post("/api/admin/vehicle-events/:eventId/odometer-corrections"', 'app.get("/api/admin/incidents"');
  assert.match(operations, /vehicle_events WHERE id=\? AND tenant_id=\?/);
  assert.match(operations, /vehicle_event_odometer_corrections\(tenant_id,/);
  assert.match(operations, /vehicle_event_photos\(tenant_id,/);
  assert.match(operations, /vehicle_events e WHERE e\.tenant_id=\?/);
  assert.match(operations, /bookings WHERE id=\? AND tenant_id=\?/);
});

test("customer and admin notifications resolve the current tenant explicitly", () => {
  assert.match(server, /const notify=\(userId,title,body,tenantId\)/);
  assert.match(server, /notifyAdmin=\(message,tenantId=null\)/);
  assert.match(server, /SELECT slug FROM tenants WHERE id=\?/);
  assert.match(server, /getTenantTelegramConfig\(tenant\.slug\)/);
  assert.doesNotMatch(server, /topAvtoTenantId/);
  const webhook = section('app.post("/api/payments/tbank/notification"', 'app.get("/api/profile/documents"');
  assert.match(webhook, /payment\.tenant_id/);
});


test("profile documents, loyalty and sensitive file routes are tenant-local", () => {
  const profile = section('app.post("/api/profile/documents"', 'app.post("/api/bookings/:id/documents"');
  assert.match(profile, /ON CONFLICT\(tenant_id,user_id,document_type\)/);
  const loyalty = section('app.get("/api/loyalty"', 'app.get("/api/extras"');
  assert.match(loyalty, /tenant_memberships WHERE tenant_id=\?/);
  assert.match(server, /UPDATE tenant_memberships SET loyalty_points/);
  assert.match(server, /const getLoyaltySettings=tenantId=>/);
  assert.match(server, /tenant_settings WHERE tenant_id=\?/);
  const legacyPhoto = section('app.get("/api/admin/inspections/:id/photo"', 'app.post("/api/admin/bookings/:id/penalties"');
  assert.match(legacyPhoto, /vehicle_events WHERE id=\? AND tenant_id=\?/);
  const penalty = section('app.post("/api/admin/bookings/:id/penalties"', 'app.get("/api/admin/finance-summary"');
  assert.match(penalty, /bookings WHERE id=\? AND tenant_id=\?/);
  assert.match(penalty, /INSERT INTO penalties\(tenant_id,/);
  assert.match(server, /api\/admin\/backup",auth,admin,\(req,res\)=>res\.status\(501\)/);
});


test("document verification settings are stored per tenant", () => {
  assert.match(server, /const requireApprovedDocuments=tenantId=>db\.prepare\("SELECT value FROM tenant_settings WHERE tenant_id=\?/);
  assert.match(server, /INSERT INTO tenant_settings\(tenant_id,key,value\)/);
  assert.match(server, /requireApprovedDocuments\(req\.tenant\.tenantId\)/);
});


test("all emitted notifications carry an explicit tenant identifier", () => {
  const calls = server.split("\n").filter(line =>
    /\bnotify\(/.test(line) && !/const notify=/.test(line)
  );
  assert.ok(calls.length >= 15, "expected notification call sites to be covered");
  for (const call of calls) {
    assert.match(call, /req\.tenant\.tenantId|row\.tenantId|payment\.tenant_id/);
  }
  const adminCalls = server.split("\n").filter(line =>
    /\bnotifyAdmin\(/.test(line) && !/const notifyAdmin=/.test(line)
  );
  assert.ok(adminCalls.length >= 5, "expected admin notification call sites to be covered");
  for (const call of adminCalls) {
    assert.match(call, /req\.tenant\.tenantId|payment\.tenant_id/);
  }
});

test("private file resolver rejects symlinks and non-regular files", () => {
  const resolver = privateFile;
  assert.match(resolver, /fs\.lstatSync\(resolved\)/);
  assert.match(resolver, /stat\.isSymbolicLink\(\)/);
  assert.match(resolver, /stat\.isFile\(\)/);
  assert.match(resolver, /fs\.realpathSync\(resolved\)/);
  assert.match(resolver, /privateDirReal\s*\+\s*path\.sep/);
});

test("private document and inspection file lookups resolve through tenant-owned rows", () => {
  const documentList = section('app.get("/api/admin/documents"', 'app.get("/api/admin/documents/:id/file"');
  assert.match(documentList, /auth,admin/);
  assert.match(documentList, /d\.tenant_id=\?/);
  const documentRoute = section('app.get("/api/admin/documents/:id/file"', 'app.patch("/api/admin/documents/:id/review"');
  assert.match(documentRoute, /auth,admin/);
  assert.match(documentRoute, /documents WHERE id=\? AND tenant_id=\?/);
  assert.match(documentRoute, /Cache-Control.*private, no-store/);
  const photoRoute = section('app.get("/api/admin/vehicle-events/:eventId/photos/:photoId"', 'app.get("/api/admin/bookings/:id/inspection-act/:eventType"');
  assert.match(photoRoute, /auth,operationsAccess/);
  assert.match(photoRoute, /vehicle_events WHERE id=\? AND tenant_id=\?/);
  assert.match(photoRoute, /vehicle_event_photos WHERE id=\? AND tenant_id=\? AND vehicle_event_id=\?/);
  const incidentPhoto = section('app.get("/api/admin/incidents/:id/photo"', 'app.patch("/api/admin/incidents/:id/repair-status"');
  assert.match(incidentPhoto, /auth,operationsAccess/);
  assert.match(incidentPhoto, /vehicle_incidents WHERE id=\? AND tenant_id=\?/);
  const legacyPhoto = section('app.get("/api/admin/inspections/:id/photo"', 'app.post("/api/admin/bookings/:id/penalties"');
  assert.match(legacyPhoto, /auth,operationsAccess/);
  assert.match(legacyPhoto, /vehicle_events WHERE id=\? AND tenant_id=\?/);
  assert.match(server, /const privateDir=path\.resolve\(process\.env\.PRIVATE_UPLOADS_DIR\|\|path\.join\(here,"\.\.\/private_uploads"\)\)/);
  assert.match(server, /app\.use\(express\.static\(path\.resolve\(here,"\.\.\/public"\)\)\)/);
  assert.doesNotMatch(server, /express\.static\(privateDir/);
});

test("expired booking holds update and notify only through each row's tenant", () => {
  const worker = section("const expirePendingBookingHolds=", "expirePendingBookingHolds();");
  assert.match(worker, /SELECT id,tenant_id tenantId,user_id userId FROM bookings/);
  assert.match(worker, /UPDATE bookings SET status='cancelled' WHERE id=\? AND tenant_id=\?/);
  assert.match(worker, /booking_status_history\(tenant_id,booking_id/);
  assert.match(worker, /releasePromoRedemption\(row\.id,row\.tenantId\)/);
  assert.match(worker, /restoreLoyaltyForBooking\(row\.id,row\.tenantId\)/);
  assert.match(worker, /notify\(row\.userId,[\s\S]*row\.tenantId\)/);
});


test("staff authorization and portals use the selected tenant membership role", () => {
  const authRoute = section("function auth(req,res,next)", "const hasFullStaffAccess=");
  assert.match(authRoute, /u\.tenantRole=req\.tenant\.tenantRole/);
  assert.match(authRoute, /u\.tenantId=req\.tenant\.tenantId/);
  assert.match(server, /function tenantSelectorForRequest\(req\)/);
  assert.match(server, /resolvePublicTenant\(db,req\.hostname\)\.slug/);
  const login = section('app.post("/api/auth/login"', 'app.post("/api/auth/logout"');
  assert.match(login, /resolveTenantContext\(db,row\.id,tenantSelectorForRequest\(req\)\)/);
  assert.match(login, /phone_e164=\?/);
  assert.match(login, /normalizeRuPhone\(req\.body\?\.phone\)/);
  assert.doesNotMatch(login, /staffLogin|WHERE email=/);
  assert.match(login, /tenantRole:tenant\.tenantRole/);
  assert.equal((login.match(/resolveTenantContext\(db,row\.id,tenantSelectorForRequest\(req\)\)/g) || []).length, 1);
  assert.doesNotMatch(login, /resolveTenantContext\(db,row\.id,req\.get\("x-topavto-tenant"\)/);
  assert.match(adminClient, /session\.user\.tenantRole/);
  assert.match(adminClient, /d\.user\.tenantRole/);
  assert.match(operationsClient, /d\.user\.tenantRole==='owner'\?'manager':d\.user\.tenantRole/);
});

test("every finance refund aggregate is correlated to the payment tenant", () => {
  const finance = section('app.get("/api/admin/finance-summary"', 'const vehicleDocumentOut=');
  assert.doesNotMatch(
    finance,
    /FROM payment_refunds r WHERE r\.payment_id=p\.id AND r\.status='processed'/
  );
  assert.match(finance, /r\.tenant_id=p\.tenant_id/);
});

test("booking return-event existence checks are tenant-correlated", () => {
  assert.doesNotMatch(server, /FROM vehicle_events e WHERE e\.booking_id=b\.id/);
  assert.doesNotMatch(server, /FROM vehicle_events e WHERE e\.booking_id=outstanding\.id/);
  assert.match(server, /FROM vehicle_events e WHERE e\.tenant_id=b\.tenant_id AND e\.booking_id=b\.id/);
  assert.match(server, /FROM vehicle_events e WHERE e\.tenant_id=outstanding\.tenant_id AND e\.booking_id=outstanding\.id/);
});

test("booking promo and loyalty helpers require the tenant context", () => {
  assert.match(server, /releasePromoRedemption=db\.transaction\(\(bookingId,tenantId\)=>\{/);
  assert.match(server, /restoreLoyaltyForBooking=db\.transaction\(\(bookingId,tenantId\)=>\{/);
  assert.match(server, /awardLoyaltyForBooking=db\.transaction\(\(bookingId,tenantId\)=>\{/);
  assert.match(server, /FROM bookings WHERE id=\? AND tenant_id=\?["']\)\.get\(bookingId,tenantId\)/);
  assert.doesNotMatch(server, /releasePromoRedemption\((?:b\.id|booking\.id|id|row\.id|bookingId)\);/);
  assert.doesNotMatch(server, /restoreLoyaltyForBooking\((?:b\.id|booking\.id|id|row\.id|bookingId)\);/);
  assert.doesNotMatch(server, /awardLoyaltyForBooking\((?:id|payment\.booking_id)\);/);
  assert.match(server, /awardLoyaltyForBooking\(payment\.booking_id,payment\.tenant_id\)/);
});

test("T-Bank webhook resolves the payment through its tenant-owned booking and only transitions pending payments", () => {
  const webhook = section('app.post("/api/payments/tbank/notification"', 'app.get("/api/profile/documents"');
  assert.match(webhook, /JOIN bookings b ON b\.id=p\.booking_id AND b\.tenant_id=p\.tenant_id/);
  assert.match(webhook, /payment\.status==="pending"/);
  assert.match(webhook, /WHERE id=\? AND tenant_id=\? AND status='pending'/);
  assert.match(webhook, /if\(updated\.changes\)/);
  assert.doesNotMatch(webhook, /payment\.status!==\"paid\"/);
});

test("payment status polling is scoped to the requesting tenant and settles only once", () => {
  const route = section('app.get("/api/bookings/:id/payment"', 'app.get("/api/bookings/:id/contract"');
  assert.match(route, /bookings WHERE id=\? AND tenant_id=\? AND user_id=\?/);
  assert.match(route, /payments WHERE tenant_id=\? AND booking_id=\?/);
  assert.match(route, /UPDATE payments SET status='paid'.*WHERE id=\? AND tenant_id=\? AND status='pending'/);
  assert.match(route, /if\(settled\.changes\)/);
  assert.match(route, /awardLoyaltyForBooking\(b\.id,req\.tenant\.tenantId\)/);
  assert.match(route, /notifyAdmin\([\s\S]*req\.tenant\.tenantId\)/);
  assert.match(route, /UPDATE payments SET status='failed'.*WHERE id=\? AND tenant_id=\? AND status='pending'/);
});

test("vehicle inspection photo counts are correlated to the parent event tenant", () => {
  const history = section('app.get("/api/admin/cars/:id/profile"', 'app.get("/api/admin/cars/:id/documents"');
  assert.match(history, /vehicle_event_photos p WHERE p\.tenant_id=e\.tenant_id AND p\.vehicle_event_id=e\.id/);
});

test("notification helper requires an explicit tenant and active membership", () => {
  const helper = section("const notify=", "const businessToday=");
  assert.match(helper, /const notify=\(userId,title,body,tenantId\)=>/);
  assert.match(helper, /INSERT INTO notifications\(tenant_id,user_id,title,body\) SELECT \?,\?,\?,\? WHERE EXISTS/);
  assert.match(helper, /tenant_id=\? AND user_id=\? AND status='active'/);
  assert.doesNotMatch(helper, /memberships\.length!==1/);
});

test("phone login issues a staff session cookie for owner and manager memberships", () => {
  const login = section('app.post("/api/auth/login"', 'app.post("/api/auth/logout"');
  assert.match(login, /setSessionCookie\(res,token,p\.data\.remember,staff\)/);
  assert.match(login, /staff=\["owner","manager"\]\.includes\(tenant\.tenantRole\)/);
});

test("password change selects session cookie from tenant membership role", () => {
  const route = section('app.post("/api/auth/change-password"', 'app.patch("/api/profile"');
  assert.match(route, /setSessionCookie\(res,token,true,\["owner","manager"\]\.includes\(req\.user\.tenantRole\)\)/);
  assert.doesNotMatch(route, /req\.user\.staffRole/);
});


test("existing global accounts can be linked as tenant-local staff without changing global roles", () => {
  const link = section('app.post("/api/admin/staff/link"', 'app.patch("/api/admin/staff/:id/role"');
  assert.match(link, /SELECT id,name,email,phone,role,is_active FROM users WHERE phone_e164=/);
  assert.match(link, /normalizeRuPhone\(p\.data\.phone\)/);
  assert.match(link, /target.role!=="customer"\|\|!target.is_active/);
  assert.match(link, /tenant_memberships WHERE tenant_id=\? AND user_id=\?/);
  assert.match(link, /INSERT INTO tenant_memberships\(tenant_id,user_id,tenant_role,status\)/);
  assert.doesNotMatch(link, /UPDATE users|INSERT INTO users/);
  const role = section('app.patch("/api/admin/staff/:id/role"', 'app.patch("/api/admin/staff/:id/status"');
  const status = section('app.patch("/api/admin/staff/:id/status"', 'const normalizeRuPhone=');
  assert.doesNotMatch(role + status, /u.staff_role IS NOT NULL/);
  assert.match(role, /UPDATE tenant_memberships SET tenant_role=\? WHERE tenant_id=\?/);
  assert.match(status, /UPDATE tenant_memberships SET status=\? WHERE tenant_id=\?/);
  const create = section('app.post("/api/admin/staff",auth,admin', 'app.post("/api/admin/staff/link"');
  assert.match(create, /phone_e164/);
  assert.match(create, /normalizeRuPhone\(p\.data\.phone\)/);
  assert.match(create, /must_change_password/);
});


test("platform tenant management requires explicit platform-admin membership", () => {
  const guard = section("const platformAdmin=", 'app.get("/api/platform/tenants"');
  assert.match(guard, /FROM platform_admins WHERE user_id=\? AND status='active'/);
  const list = section('app.get("/api/platform/tenants"', 'app.post("/api/platform/tenants"');
  assert.match(list, /platformAuth,platformAdmin/);
  assert.match(list, /FROM tenants t/);
  const create = section('app.post("/api/platform/tenants"', 'app.patch("/api/platform/tenants/:id/status"');
  assert.match(create, /platformAuth,platformAdmin/);
  assert.match(create, /owner.role!=="customer"\|\|!owner.is_active/);
  assert.match(create, /INSERT INTO tenants\(name,slug,status,plan_code\)/);
  assert.match(create, /INSERT INTO tenant_memberships\(tenant_id,user_id,tenant_role,status\)/);
  assert.match(create, /db.transaction/);
  assert.match(create, /domainSetupRequired:true/);
  const status = section('app.patch("/api/platform/tenants/:id/status"', 'app.get("/api/admin/session"');
  assert.match(status, /platformAuth,platformAdmin/);
  assert.match(status, /UPDATE tenants SET status=/);
});


test("platform operator has an isolated session and does not need tenant membership", () => {
  const login = section('app.post("/api/platform/auth/login"', 'app.post("/api/platform/auth/logout"');
  assert.match(login, /FROM platform_admins WHERE user_id=\? AND status='active'/);
  assert.match(login, /scope:"platform"/);
  assert.match(login, /drivenow_platform_session/);
  assert.match(login, /path:"\/api\/platform"/);
  const guard = section("function platformAuth(", 'app.post("/api/platform/auth/login"');
  assert.match(guard, /p.scope!=="platform"/);
  assert.match(guard, /FROM platform_admins WHERE user_id=\? AND status='active'/);
  assert.doesNotMatch(guard, /resolveTenantContext|tenant_memberships/);
  const routes = section('app.get("/api/platform/tenants"', 'app.get("/api/admin/session"');
  assert.match(routes, /platformAuth,platformAdmin/);
  assert.doesNotMatch(routes, /auth,platformAdmin/);
  assert.match(server, /drivenow_platform_session/);
});


test("platform operator bootstrap is restricted to explicit provisioning paths", () => {
  const script = fs.readFileSync(path.join(here, "../scripts/grant-platform-admin.js"), "utf8");
  assert.match(script, /process\.argv\.includes\("--confirm"\)/);
  assert.match(script, /SELECT id,name,phone,phone_e164,role,is_active FROM users WHERE phone_e164=\?/);
  assert.match(script, /user\.role !== "customer" \|\| !user\.is_active/);
  assert.match(script, /INSERT INTO platform_admins/);
  assert.doesNotMatch(script, /app\.(get|post|put|patch|delete)\(/);
  const pkg = JSON.parse(fs.readFileSync(path.join(here, "../package.json"), "utf8"));
  assert.equal(pkg.scripts["platform:grant-admin"], "node scripts/grant-platform-admin.js");
});

test("platform-only operators can rotate a temporary password without tenant membership", () => {
  const password = section('app.post("/api/platform/auth/change-password"', 'app.get("/api/platform/auth/me"');
  assert.match(password, /newPassword:z\.string\(\)\.min\(12\)/);
  assert.match(password, /must_change_password=0/);
  assert.match(password, /scope:"platform"/);
  const guard = section("const platformAdmin=", 'app.get("/api/platform/tenants"');
  assert.match(guard, /mustChangePassword/);
});


test("platform operator console uses only platform-scoped endpoints", () => {
  const page = platformPage + platformClient, client = platformClient, styles = platformStyles;
  assert.match(client, /fetch\("\/api\/platform"/);
  assert.match(client, /\/auth\/login/);
  assert.match(client, /\/auth\/change-password/);
  assert.match(client, /\/tenants/);
  assert.match(client, /\/status/);
  assert.match(page, /DNS TXT/);
  assert.doesNotMatch(page+client, /\/api\/admin|\/api\/auth|profile_documents|passport|driver.?license/i);
  assert.match(page, /<script src="\/js\/platform\.js" defer>/);
  assert.match(page, /<link rel="stylesheet" href="\/css\/platform\.css">/);
  assert.doesNotMatch(page, /<script>|<style>|\sstyle="/);
  assert.match(styles, /@media\(max-width:560px\)/);
  const me = section('app.get("/api/platform/auth/me"', "const platformAdmin=");
  assert.match(me, /mustChangePassword/);
});


test("Content Security Policy is enforced without inline platform assets", () => {
  assert.match(server, /contentSecurityPolicy:\{\s*reportOnly:false/);
  assert.match(server, /scriptSrc:\["'self'"\]/);
  assert.match(server, /styleSrc:\["'self'"\]/);
  assert.match(server, /styleSrcAttr:\["'none'"\]/);
  assert.match(platformPage, /<script src="\/js\/platform\.js" defer>/);
  assert.match(platformPage, /<link rel="stylesheet" href="\/css\/platform\.css">/);
  assert.doesNotMatch(platformPage, /<script>|<style>|\sstyle="/);
  assert.doesNotMatch(platformClient, /\sstyle="/);
});

test("platform authentication has its own brute-force rate limit", () => {
  assert.match(server, /app\.use\("\/api\/platform\/auth",rateLimit\(/);
  assert.match(server, /PLATFORM_AUTH_RATE_LIMIT\|\|10/);
});


test("platform operator can update a tenant plan without implying billing", () => {
  const plan = section('app.patch("/api/platform/tenants/:id/plan"', 'app.patch("/api/platform/tenants/:id/status"');
  assert.match(plan, /z\.enum\(\["starter","business","pro","founding"\]\)/);
  assert.match(plan, /UPDATE tenants SET plan_code=/);
  assert.match(plan, /billingRequired:true/);
  const page = platformPage + platformClient, client = platformClient;
  assert.match(client, /data-plan-id/);
  assert.ok(client.includes('api("/tenants/"+id+"/plan"'));
});


test("platform audit log is available only through the platform operator API", () => {
  const audit = section('app.get("/api/platform/audit"', 'app.get("/api/platform/tenants"');
  assert.match(audit, /platformAuth,platformAdmin/);
  assert.match(audit, /platform_audit_logs/);
  const page = platformPage + platformClient, client = platformClient;
  assert.match(page, /Журнал действий платформы/);
  assert.ok(client.includes('api("/audit?limit=100")'));
  assert.match(client, /refreshAudit/);
  assert.match(client, /JSON\.stringify\(event\.details\|\|\{\},null,2\)/);
});


test("platform audit history is separate from tenant audit data", () => {
  const dbSource = fs.readFileSync(path.join(here, "../src/db.js"), "utf8");
  assert.match(dbSource, /CREATE TABLE IF NOT EXISTS platform_audit_logs/);
  assert.match(server, /const writePlatformAudit=/);
  const audit = section('app.get("/api/platform/audit"', 'app.get("/api/platform/tenants"');
  assert.match(audit, /platformAuth,platformAdmin/);
  assert.match(audit, /FROM platform_audit_logs/);
  const page = platformPage + platformClient, client = platformClient;
  assert.match(page, /Журнал действий платформы/);
  assert.match(client, /api\("\/audit\?limit=100"\)/);
});


test("tenant preflight blocks compatibility tenant_id defaults before second tenant", () => {
  const preflight = fs.readFileSync(path.join(here, "../scripts/tenant-migration-preflight.js"), "utf8");
  assert.match(preflight, /activeOrTrialTenantCount/);
  assert.match(preflight, /tenantIdDefaultsForMultipleTenants: tenantCount > 1/);
  assert.match(preflight, /tenantIdColumn\?\.dflt_value/);
});


test("private uploads reject stored filenames that escape the private directory", () => {
  const guard = privateFile;
  assert.match(guard, /name\.includes\("\/"\)/);
  assert.match(guard, /name\.includes\("\\\\"\)/);
  assert.match(guard, /path\.resolve\(privateDir,\s*name\)/);
  const documents = section('app.get("/api/admin/documents/:id/file"', 'app.patch("/api/admin/documents/:id/review"');
  assert.match(documents, /privateFilePath\(d\.stored_name\)/);
  const inspections = section('app.get("/api/admin/vehicle-events/:eventId/photos/:photoId"', 'app.get("/api/admin/bookings/:id/inspection-act/');
  assert.match(inspections, /privateFilePath\(storedName\)/);
});


test("literal inserts into tenant-owned business tables always include tenant_id", () => {
  const tenantTables = new Set([
    "cars","bookings","documents","payments","notifications","profile_documents",
    "vehicle_events","vehicle_event_photos","penalties","contract_signatures",
    "vehicle_event_odometer_corrections","vehicle_maintenance","vehicle_expenses",
    "booking_status_history","promo_codes","promo_redemptions","extra_services",
    "booking_extras","audit_logs","loyalty_settings","loyalty_ledger",
    "vehicle_incidents","booking_deposits","payment_refunds",
    "booking_cancellation_requests","maintenance_alerts","booking_reminders",
    "booking_extension_requests","vehicle_preparation_checks","vehicle_documents",
    "vehicle_document_alerts","customer_notes","tenant_settings"
  ]);
  const insert = /INSERT\s+(?:OR\s+(?:IGNORE|REPLACE)\s+)?INTO\s+([a-z_]+)\s*\(([^)]*)\)/gi;
  for (const match of server.matchAll(insert)) {
    if (!tenantTables.has(match[1].toLowerCase())) continue;
    const columns = match[2].split(",").map(column => column.trim().replace(/["`]/g,"").toLowerCase());
    assert.ok(columns.includes("tenant_id"), `INSERT into ${match[1]} must explicitly include tenant_id`);
  }
});


test("platform tenant onboarding can create a one-time owner credential atomically", () => {
  const create = section('app.post("/api/platform/tenants"', 'app.patch("/api/platform/tenants/:id/plan"');
  assert.match(create, /ownerName:z\.string\(\)/);
  assert.match(create, /crypto\.randomBytes\(24\)\.toString\("base64url"\)/);
  assert.match(create, /bcrypt\.hashSync\(temporaryPassword,12\)/);
  assert.match(create, /INSERT INTO users\(name,email,phone,phone_e164,password_hash,role,is_active,must_change_password\) VALUES\(\?,\?,\?,\?,\?,\'customer\',1,1\)/);
  assert.match(create, /ownerPhone:z\.string\(\)/);
  assert.match(create, /phone_e164=\?/);
  assert.match(create, /db\.transaction/);
  assert.match(create, /temporaryPassword:created\.temporaryPassword/);
  assert.doesNotMatch(create, /writePlatformAudit\([^;]*temporaryPassword/);
  const page = platformPage + platformClient, client = platformClient;
  assert.match(page, /id="ownerName"/);
  assert.match(page, /id="credentialNotice"/);
  assert.match(client, /temporaryPassword/);
});


test("custom domain management is isolated behind platform operator authorization", () => {
  const add = section('app.post("/api/platform/tenants/:id/domains"', 'app.post("/api/platform/domains/:id/verify"');
  assert.match(add, /platformAuth,platformAdmin/);
  assert.match(add, /normalizeTenantHostname/);
  assert.match(add, /randomBytes\(24\)/);
  assert.match(add, /VALUES\(\?,\?,\?,'pending'\)/);
  const verify = section('app.post("/api/platform/domains/:id/verify"', 'app.delete("/api/platform/domains/:id"');
  assert.match(verify, /platformAuth,platformAdmin/);
  assert.match(verify, /resolveTxt/);
  assert.match(verify, /hasTenantDomainTxtProof/);
  assert.match(verify, /status='active'/);
  const remove = section('app.delete("/api/platform/domains/:id"', 'app.get("/api/platform/tenants"');
  assert.match(remove, /platformAuth,platformAdmin/);
  assert.match(remove, /UPDATE tenant_domains SET status='disabled'/);
  const dbSource = fs.readFileSync(path.join(here, "../src/db.js"), "utf8");
  assert.match(dbSource, /CREATE TABLE IF NOT EXISTS tenant_domains/);
  const tenancySource = fs.readFileSync(path.join(here, "../src/tenancy.js"), "utf8");
  assert.match(tenancySource, /domainStatus !== "active"/);
});

test("platform domain onboarding is exposed once in the operator interface", () => {
  const page = platformPage + platformClient, client = platformClient;
  assert.match(page, /Домены автопрокатов/);
  assert.match(page, /DNS TXT/);
  assert.ok(client.includes('api("/domains")'));
  assert.ok(client.includes('api("/tenants/"+$("domainTenant").value+"/domains"'));
  assert.equal((page.match(/id="refreshAudit"/g)||[]).length,1,"audit panel must not be duplicated");
  assert.equal((page.match(/id="auditRows"/g)||[]).length,1,"audit table must not be duplicated");
  assert.equal((page.match(/id="domainForm"/g)||[]).length,1,"domain form must be unique");
});


test("second-tenant onboarding and access require a clean isolation preflight", () => {
  const readinessRoute = section('app.get("/api/platform/readiness"', 'app.get("/api/platform/tenants"');
  assert.match(readinessRoute, /platformAuth,platformAdmin/);
  assert.match(readinessRoute, /getTenantIsolationBlockers\(db\)/);
  const page = platformPage + platformClient, client = platformClient;
  assert.match(page, /Готовность к подключению второго автопроката/);
  assert.ok(client.includes('api("/readiness")'));
  assert.match(client, /refreshReadiness/);
  const readiness = fs.readFileSync(path.join(here, "../src/tenant-readiness.js"), "utf8");
  assert.match(readiness, /TENANT_OWNED_TABLES/);
  assert.match(readiness, /tenant_id default/);
  assert.match(readiness, /missing tenant insert guard/);
  assert.match(server, /TENANT_ISOLATION_PREFLIGHT_BLOCKED/);
  assert.match(server, /TENANT_ISOLATION_PREFLIGHT_SKIP_FOR_TESTS/);
  const create = section('app.post("/api/platform/tenants"', 'app.patch("/api/platform/tenants/:id/plan"');
  assert.match(create, /secondTenantIsolationBlockers/);
  const registration = section('app.post("/api/auth/register"', 'app.post("/api/auth/login"');
  assert.match(registration, /publicTenant\.slug!=="topavto"/);
  assert.match(registration, /secondTenantIsolationBlockers/);
  const auth = section("function auth(", "const hasFullStaffAccess");
  assert.match(auth, /req\.tenant\.tenantSlug!=="topavto"/);
  assert.match(auth, /secondTenantIsolationBlockers/);
  const status = section('app.patch("/api/platform/tenants/:id/status"', 'app.get("/api/admin/session"');
  assert.match(status, /secondTenantIsolationBlockers/);
  const verify = section('app.post("/api/platform/domains/:id/verify"', 'app.delete("/api/platform/domains/:id"');
  assert.match(verify, /secondTenantIsolationBlockers/);
  const smoke = fs.readFileSync(path.join(here, "../scripts/browser-smoke.js"), "utf8");
  assert.match(smoke, /TENANT_ISOLATION_PREFLIGHT_SKIP_FOR_TESTS:"true"/);
});

test("manual reminder dispatch is limited to the invoking tenant while the background worker remains global", () => {
  const worker = section("const dispatchBookingReminders=", "const notifyAdmin=");
  assert.match(worker, /const dispatchBookingReminders=\(tenantId=null\)=>/);
  assert.match(worker, /scopedTenantId===null\?"":" AND b\.tenant_id=\?"/);
  assert.match(worker, /join\(" OR "\)\+"\)"\+\(scopedTenantId/);
  const manual = section('app.post("/api/admin/booking-reminders/run"', 'app.post("/api/payments/tbank/notification"');
  assert.match(manual, /dispatchBookingReminders\(req\.tenant\.tenantId\)/);
  assert.doesNotMatch(manual, /dispatchBookingReminders\(\)/);
});

test("platform tenant status gate covers trial as well as active because both are routable", () => {
  const statusRoute = section('app.patch("/api/platform/tenants/:id/status"', 'app.get("/api/admin/session"');
  assert.match(statusRoute, /if\(\["active","trial"\]\.includes\(p\.data\.status\) && tenantRegistryCount\(\)>1\)/);
  assert.match(statusRoute, /secondTenantIsolationBlockers\(\)/);
});


test("every admin API route enforces authentication and tenant staff permissions", () => {
  const routePattern = /app\.(get|post|put|patch|delete)\(\s*["']([^"']+)["']\s*,([\s\S]{0,180}?)=>/g;
  const adminRoutes = [];
  let match;
  while ((match = routePattern.exec(server))) {
    if (!match[2].startsWith("/api/admin")) continue;
    const middleware = match[3];
    assert.match(middleware, /\bauth\b/, match[2] + " must authenticate");
    assert.match(
      middleware,
      /\b(admin|operationsAccess|financeAccess|fleetAccess|fleetReadAccess|requireStaff)\b/,
      match[2] + " must enforce tenant staff permissions"
    );
    adminRoutes.push(match[2]);
  }
  assert.ok(adminRoutes.length >= 50, "the route audit should cover the full admin API");

  const platformRoutes = [];
  routePattern.lastIndex = 0;
  while ((match = routePattern.exec(server))) {
    if (!match[2].startsWith("/api/platform")) continue;
    if (match[2] === "/api/platform/auth/login") continue;
    assert.match(match[3], /\bplatformAuth\b/, match[2] + " must authenticate the platform operator");
    if (!match[2].startsWith("/api/platform/auth/")) {
      assert.match(match[3], /\bplatformAdmin\b/, match[2] + " must enforce active platform-admin status");
    }
    platformRoutes.push(match[2]);
  }
  assert.ok(platformRoutes.length >= 10, "the route audit should cover the platform API");
});


test("business workspace API is scoped to the authenticated tenant and exposes no cross-tenant records", () => {
  const route = section('app.get("/api/business/workspace"', 'app.get("/api/admin/session"');
  assert.match(route, /auth,admin/);
  assert.match(route, /WHERE id=\?["']\)\.get\(req\.tenant\.tenantId\)/);
  assert.match(route, /tenant_memberships WHERE tenant_id=\?/);
  assert.match(route, /cars WHERE tenant_id=\?/);
  assert.match(route, /bookings WHERE tenant_id=\?/);
  assert.match(route, /tenant_domains WHERE tenant_id=\?/);
  assert.match(route, /account:\{id:req\.user\.id/);
});

test("profitability CSV correlates payment and booking tenants in every revenue join", () => {
  const exportRoute = section('app.get("/api/admin/finance-export/:type"', 'const vehicleDocumentOut=');
  assert.match(exportRoute, /FROM payments p JOIN bookings b ON b\.id=p\.booking_id AND b\.tenant_id=p\.tenant_id WHERE b\.tenant_id=c\.tenant_id/);
  const apiRoute = section('app.get("/api/admin/fleet-profitability"', 'const financePeriod=');
  assert.match(apiRoute, /JOIN bookings b ON b\.id=p\.booking_id AND b\.tenant_id=p\.tenant_id/);
});
