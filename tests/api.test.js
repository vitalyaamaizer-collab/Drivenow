import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { createServer } from "node:http";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { decryptBackupFile } from "../src/backup-crypto.js";

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function dateOffset(days) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

test("API smoke: registration, auth, availability, booking conflicts and admin access", { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "topavto-api-test-"));
  const port = await freePort();
  const tbankPort = await freePort();
  const mockPaymentId = "900001";
  let mockPaymentSequence = 900001;
  const tbankServer = createServer((req,res)=>{
    let body="";
    req.on("data",chunk=>{body+=chunk.toString()});
    req.on("end",()=>{
      if(req.url==="/v2/Init"){
        res.writeHead(200,{"Content-Type":"application/json"});
        res.end(JSON.stringify({Success:true,PaymentURL:"https://payments.example.test/checkout",PaymentId:String(mockPaymentSequence++)}));
      }else{
        res.writeHead(404,{"Content-Type":"application/json"});
        res.end(JSON.stringify({Success:false}));
      }
    });
  });
  await new Promise((resolve,reject)=>tbankServer.listen(tbankPort,"127.0.0.1",resolve).once("error",reject));
  const base = `http://127.0.0.1:${port}`;
  const tenantHost = new URL(base).host;
  const tenantOrigin = base;
  const backupEncryptionKey = crypto.randomBytes(32).toString("base64");
  const backupJobToken = crypto.randomBytes(32).toString("hex");
  const server = spawn(process.execPath, ["src/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "development",
      PORT: String(port),
      CORS_ORIGIN: tenantOrigin,
      AUTH_RATE_LIMIT: "100",
      API_RATE_LIMIT: "1000",
      DATABASE_FILE: path.join(directory, "test.sqlite"),
      PRIVATE_UPLOADS_DIR: path.join(directory, "uploads"),
      JWT_SECRET: "test-only-secret-that-is-longer-than-thirty-two-characters",
      BACKUP_ENCRYPTION_KEY: backupEncryptionKey,
      BACKUP_JOB_TOKEN: backupJobToken,
      TOPAVTO_BOOTSTRAP_OWNER_PHONE: "+79990000009",
      TOPAVTO_BOOTSTRAP_OWNER_PASSWORD: "test-topavto-owner-password-123",
      TOPAVTO_BOOTSTRAP_OWNER_NAME: "Test TopAvto Owner",
      TBANK_TERMINAL_KEY: "test-terminal",
      TBANK_PASSWORD: "test-password",
      TBANK_API_URL: `http://127.0.0.1:${tbankPort}`
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let logs = "";
  server.stdout.on("data", chunk => { logs += chunk.toString(); });
  server.stderr.on("data", chunk => { logs += chunk.toString(); });
  t.after(async () => {
    server.kill("SIGTERM");
    await new Promise(resolve => {
      if (server.exitCode !== null) resolve();
      else server.once("exit", resolve);
      setTimeout(resolve, 1500);
    });
    await new Promise(resolve=>tbankServer.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });

  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (server.exitCode !== null) break;
    try {
      const response = await fetch(base + "/api/health");
      if (response.ok) { ready = true; break; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  assert.equal(ready, true, `API did not start. Server output: ${logs}`);
  const allowedCorsResponse = await fetch(base + "/api/health", { headers: { Origin: tenantOrigin } });
  assert.equal(allowedCorsResponse.headers.get("access-control-allow-origin"), tenantOrigin, "configured application origin must receive CORS permission");
  const rejectedCorsResponse = await fetch(base + "/api/health", { headers: { Origin: "https://untrusted.example.test" } });
  assert.equal(rejectedCorsResponse.headers.get("access-control-allow-origin"), null, "unlisted origins must not receive CORS permission");
  const healthHeaders = await fetch(base + "/api/health");
  const enforcedPolicy = healthHeaders.headers.get("content-security-policy") || "";
  assert.ok(enforcedPolicy.includes("default-src 'self'"), "enforced CSP must include a same-origin default policy");
  assert.ok(enforcedPolicy.includes("script-src 'self'"), "enforced CSP must restrict scripts to the same origin");
  assert.ok(enforcedPolicy.includes("report-uri /api/csp-report"), "CSP violations must be sent to the report collector");
  assert.ok(enforcedPolicy.includes("style-src 'self'"), "CSP must allow stylesheets only from the same origin");
  assert.ok(enforcedPolicy.includes("style-src-attr 'none'"), "CSP must block inline style attributes");
  assert.ok(!enforcedPolicy.includes("unsafe-inline"), "CSP must not allow inline styles");
  assert.equal(healthHeaders.headers.get("content-security-policy-report-only"), null, "CSP must be enforced, not report-only");

  const cspReport = await fetch(base + "/api/csp-report", {
    method: "POST",
    headers: { "Content-Type": "application/csp-report" },
    body: JSON.stringify({ "csp-report": {
      "effective-directive": "script-src-elem",
      "violated-directive": "script-src 'self'",
      "blocked-uri": "https://third-party.example.test/script.js?secret=not-logged",
      disposition: "report"
    } })
  });
  assert.equal(cspReport.status, 204, "CSP report endpoint must accept valid legacy reports");
  const modernCspReport = await fetch(base + "/api/csp-report", {
    method: "POST",
    headers: { "Content-Type": "application/reports+json" },
    body: JSON.stringify([{ type: "csp-violation", body: { effectiveDirective: "style-src-attr", disposition: "report", statusCode: 200 } }])
  });
  assert.equal(modernCspReport.status, 204, "CSP report endpoint must accept Reporting API reports");
  const malformedCspReport = await fetch(base + "/api/csp-report", {
    method: "POST",
    headers: { "Content-Type": "application/csp-report" },
    body: "{invalid"
  });
  assert.equal(malformedCspReport.status, 400, "CSP report endpoint must reject malformed payloads");

  const call = async (url, options = {}) => {
    const headers = { "Content-Type": "application/json", Host: tenantHost, ...(options.headers || {}) };
    if (typeof headers.Authorization === "string" && headers.Authorization.startsWith("Bearer drivenow_")) {
      headers.Cookie = headers.Authorization.slice(7);
      delete headers.Authorization;
    }
    if (typeof headers.Cookie === "string" && headers.Cookie.startsWith("drivenow_staff_session=")) {
      headers["X-TopAvto-Portal"] = "staff";
    }
    const requestOptions = { ...options };
    delete requestOptions.omitOrigin;
    if (headers.Cookie && !options.omitOrigin) headers.Origin = new URL(base).origin;
    const response = await fetch(base + url, { ...requestOptions, headers });
    const body = await response.json().catch(() => ({}));
    body.apiReturnedToken = Object.hasOwn(body, "token");
    const setCookie = response.headers.get("set-cookie");
    if (setCookie) body.token = setCookie.split(";")[0]; // test-only cookie handle, not an API token
    return { response, body };
  };

  const registration = await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      name: "Тестовый клиент",
      email: "client@example.test",
      password: "customer-password-123",
      phone: "+79990000000"
    })
  });
  assert.equal(registration.response.status, 201, JSON.stringify(registration.body));
  assert.equal(registration.body.apiReturnedToken, false, "registration must not expose a session token in JSON");
  const sessionCookie = registration.response.headers.get("set-cookie");
  assert.match(sessionCookie || "", /drivenow_customer_session=/);
  assert.match(sessionCookie || "", /HttpOnly/i);
  assert.match(sessionCookie || "", /SameSite=Strict/i);
  assert.ok((sessionCookie || "").includes("Path=/api"));
  const cookieValue = sessionCookie.split(";")[0];
  const cookieOnlySession = await call("/api/auth/me", { headers: { Cookie: cookieValue } });
  assert.equal(cookieOnlySession.response.status, 200, "HttpOnly session cookie must authenticate without a bearer token");
  assert.equal(cookieOnlySession.body.apiReturnedToken, false);
  const bearerOnlySession = await call("/api/auth/me", { headers: { Authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.test.signature" } });
  assert.equal(bearerOnlySession.response.status, 401, "Bearer-only authentication must be rejected");
  const customerCookieInStaffPortal = await call("/api/auth/me", {
    headers: { Cookie: cookieValue, "X-TopAvto-Portal": "staff" }
  });
  assert.equal(customerCookieInStaffPortal.response.status, 401, "customer cookie must not authenticate the staff portal");
  const blockedCrossSiteMutation = await call("/api/auth/logout", { method: "POST", headers: { Cookie: cookieValue }, omitOrigin: true });
  assert.equal(blockedCrossSiteMutation.response.status, 403, "cookie-authenticated mutations must reject requests without a same-origin Origin");
  const customerToken = registration.body.token;
  assert.ok(customerToken);

  const phoneLogin = await call("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ phone: "+7 999 000-00-00", password: "customer-password-123", remember: true })
  });
  assert.equal(phoneLogin.response.status, 200);
  assert.equal(phoneLogin.body.apiReturnedToken, false, "phone login must not return a token to JavaScript");
  assert.equal(phoneLogin.body.user.phone_e164, "+79990000000");
  assert.ok(phoneLogin.body.token);
  const badPhoneLogin = await call("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ phone: "+7 999 000-00-00", password: "wrong-password" })
  });
  assert.equal(badPhoneLogin.response.status, 401);

  const cars = await call("/api/cars");
  assert.equal(cars.response.status, 200);
  assert.ok(cars.body.cars.length > 0);
  const carId = cars.body.cars[0].id;
  const startDate = dateOffset(10);
  const endDate = dateOffset(13);
  const authHeaders = { Cookie: customerToken, Origin: new URL(base).origin };

  const forgedPdf = new FormData();
  forgedPdf.append("document", new Blob(["this is not a PDF"], { type: "application/pdf" }), "passport.pdf");
  forgedPdf.append("documentType", "passport");
  const forgedUpload = await fetch(base + "/api/profile/documents", {
    method: "POST",
    headers: authHeaders,
    body: forgedPdf
  });
  assert.equal(forgedUpload.status, 400, "server must reject files with a forged PDF MIME type and extension: "+await forgedUpload.clone().text());
  const profileDocsAfterForgery = await call("/api/profile/documents", { headers: authHeaders });
  assert.equal(profileDocsAfterForgery.body.documents.length, 0, "rejected uploads must not be saved");

  const invalidDate = await call("/api/bookings", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      carId, startDate: "2027-02-31", endDate,
      customerName: "Тестовый клиент", customerPhone: "+79990000000"
    })
  });
  assert.equal(invalidDate.response.status, 400, "invalid booking date response: "+JSON.stringify(invalidDate.body));

  const booking = await call("/api/bookings", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      carId, startDate, endDate,
      customerName: "Тестовый клиент", customerPhone: "+79990000000"
    })
  });
  assert.equal(booking.response.status, 201);

  const customerHistory = await call(`/api/bookings/${booking.body.booking.id}/history`, { headers: authHeaders });
  assert.equal(customerHistory.response.status, 200);
  assert.equal(customerHistory.body.history.length, 1);
  assert.equal(customerHistory.body.history[0].toStatus, "pending_review");
  assert.equal(customerHistory.body.history[0].actorRole, "customer");

  const missingCustomerHistory = await call("/api/bookings/999999/history", { headers: authHeaders });
  assert.equal(missingCustomerHistory.response.status, 404);
  const unauthenticatedHistory = await fetch(base + `/api/bookings/${booking.body.booking.id}/history`);
  assert.equal(unauthenticatedHistory.status, 401);

  const availability = await call(`/api/cars/${carId}/availability?from=${dateOffset(1)}&to=${dateOffset(30)}`);
  assert.equal(availability.response.status, 200);
  assert.ok(availability.body.busy.some(period => period.startDate === startDate && period.endDate === endDate));

  const overlappingBooking = await call("/api/bookings", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      carId, startDate: dateOffset(11), endDate: dateOffset(14),
      customerName: "Тестовый клиент", customerPhone: "+79990000000"
    })
  });
  assert.equal(overlappingBooking.response.status, 409);

  const forbidden = await call("/api/admin/overview", { headers: authHeaders });
  assert.equal(forbidden.response.status, 403);

  const adminLogin = await call("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({
      phone: "+79990000009",
      password: "test-topavto-owner-password-123",
      remember: false
    })
  });
  assert.equal(adminLogin.response.status, 200);
  assert.equal(adminLogin.body.apiReturnedToken, false, "admin login must not return a token to JavaScript");
  const customerCookieInAdminPortal = await call("/api/admin/session", {
    headers: { Cookie: customerToken, "X-TopAvto-Portal": "staff" }
  });
  assert.equal(customerCookieInAdminPortal.response.status, 401, "customer cookie must not authenticate admin routes");
  const overview = await call("/api/admin/overview", {
    headers: { Authorization: `Bearer ${adminLogin.body.token}` }
  });
  assert.equal(overview.response.status, 200);
  assert.equal(overview.body.bookings.total, 1);
  for (const key of ["pendingApprovals","pickupsToday","returnsToday","overdueReturns","openIncidents","repairsInProgress","overdueMaintenance","unpaidPenalties","unpaidPenaltyAmount"]) {
    assert.equal(typeof overview.body.operations[key], "number", "owner dashboard should include numeric " + key);
  }
  const adminHeaders = { Cookie: adminLogin.body.token, "X-TopAvto-Portal": "staff", Origin: tenantOrigin, Host: tenantHost };
  const unauthReminderRun = await call("/api/admin/booking-reminders/run", { method: "POST" });
  assert.equal(unauthReminderRun.response.status, 401, "reminder dispatch is staff-only");
  const reminderRun = await call("/api/admin/booking-reminders/run", { method: "POST", headers: adminHeaders, body: JSON.stringify({}) });
  assert.equal(reminderRun.response.status, 200);
  assert.equal(typeof reminderRun.body.sent, "number");
  assert.match(reminderRun.body.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(reminderRun.body.tomorrow, /^\d{4}-\d{2}-\d{2}$/);
  const prematureDeposit = await call(`/api/admin/bookings/${booking.body.booking.id}/deposit`, {
    method: "POST", headers: adminHeaders, body: JSON.stringify({ amount: 10000, note: "Залог" })
  });
  assert.equal(prematureDeposit.response.status, 409, "deposit must not be recorded before booking approval");

  const customerDirectory = await call("/api/admin/customers?segment=pending", { headers: adminHeaders });
  assert.equal(customerDirectory.response.status, 200);
  assert.ok(customerDirectory.body.customers.some(item => item.id === registration.body.user.id), "pending segment must include clients with requests awaiting review");
  const customerProfile = await call("/api/admin/customers/" + registration.body.user.id, { headers: adminHeaders });
  assert.equal(customerProfile.response.status, 200);
  assert.equal(customerProfile.body.customer.id, registration.body.user.id);
  assert.equal(customerProfile.body.stats.totalBookings, 1);
  assert.equal(customerProfile.body.stats.pendingBookings, 1);
  assert.equal(customerProfile.body.stats.completedBookings, 0);
  assert.equal(customerProfile.body.stats.documentedReturns, 0);
  assert.equal(customerProfile.body.stats.onTimeReturns, 0);
  assert.equal(customerProfile.body.stats.lateReturns, 0);
  assert.equal(customerProfile.body.stats.returnsWithoutInspection, 0);
  assert.equal(customerProfile.body.bookings[0].id, booking.body.booking.id);
  assert.equal(customerProfile.body.documents.profile.length, 0);
  assert.deepEqual(customerProfile.body.notes, []);
  const invalidCustomerNote = await call("/api/admin/customers/" + registration.body.user.id + "/notes", { method: "POST", headers: adminHeaders, body: JSON.stringify({ note: "x" }) });
  assert.equal(invalidCustomerNote.response.status, 400);
  const customerNote = await call("/api/admin/customers/" + registration.body.user.id + "/notes", { method: "POST", headers: adminHeaders, body: JSON.stringify({ note: "Предпочитает получать автомобиль утром" }) });
  assert.equal(customerNote.response.status, 201);
  const customerProfileWithNote = await call("/api/admin/customers/" + registration.body.user.id, { headers: adminHeaders });
  assert.equal(customerProfileWithNote.body.notes.length, 1);
  assert.equal(customerProfileWithNote.body.notes[0].note, "Предпочитает получать автомобиль утром");
  assert.equal((await call("/api/admin/customers/" + registration.body.user.id + "/notes", { method: "POST", headers: authHeaders, body: JSON.stringify({ note: "Запрещённая запись" }) })).response.status, 403);
  assert.equal((await call("/api/admin/customers/999999", { headers: adminHeaders })).response.status, 404);
  assert.equal((await call("/api/admin/customers/" + registration.body.user.id, { headers: authHeaders })).response.status, 403);
  const invalidCustomerOffer = await call("/api/admin/customers/" + registration.body.user.id + "/offer", {
    method: "POST", headers: adminHeaders, body: JSON.stringify({ title: "Hi", message: "x" })
  });
  assert.equal(invalidCustomerOffer.response.status, 400, "personal offers must validate title and message");
  const customerOffer = await call("/api/admin/customers/" + registration.body.user.id + "/offer", {
    method: "POST", headers: adminHeaders, body: JSON.stringify({ title: "Персональная скидка", message: "Для вас действует специальное предложение TopAvto." })
  });
  assert.equal(customerOffer.response.status, 201);
  const customerNotifications = await call("/api/notifications", { headers: authHeaders });
  assert.ok(customerNotifications.body.notifications.some(item => item.title === "Персональная скидка"), "personal offer must appear in the customer's notification inbox");

  assert.equal(booking.body.booking.reviewStatus, "pending", "new bookings must await administrator review");
  const prematureApproval = await call(`/api/admin/bookings/${booking.body.booking.id}/status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "confirmed" })
  });
  assert.equal(prematureApproval.response.status, 409, "admin cannot confirm before both documents are approved");

  const bookingHistory = await call(`/api/admin/bookings/${booking.body.booking.id}/history`, { headers: adminHeaders });
  assert.equal(bookingHistory.response.status, 200);
  assert.equal(bookingHistory.body.history[0].toStatus, "pending_review", "new booking must create an initial history event");

  const rejectionBooking = await call("/api/bookings", {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ carId: cars.body.cars[6].id, startDate: dateOffset(40), endDate: dateOffset(43),
      customerName: "Тестовый клиент", customerPhone: "+79990000000" })
  });
  assert.equal(rejectionBooking.response.status, 201);
  const missingReason = await call(`/api/admin/bookings/${rejectionBooking.body.booking.id}/reject`, {
    method: "POST", headers: adminHeaders, body: JSON.stringify({ reason: "нет" })
  });
  assert.equal(missingReason.response.status, 400, "rejection requires a meaningful reason");
  const alternatives = await call(`/api/admin/bookings/${rejectionBooking.body.booking.id}/alternatives`, { headers: adminHeaders });
  assert.equal(alternatives.response.status, 200);
  assert.ok(alternatives.body.alternatives.length > 0, "available alternatives should be suggested for the requested dates");
  assert.ok(alternatives.body.alternatives.every(car => car.id !== cars.body.cars[6].id));
  const rejected = await call(`/api/admin/bookings/${rejectionBooking.body.booking.id}/reject`, {
    method: "POST", headers: adminHeaders, body: JSON.stringify({ reason: "Не удалось подтвердить документы клиента" })
  });
  assert.equal(rejected.response.status, 200);
  assert.equal(rejected.body.reviewStatus, "rejected");
  const rejectedCustomerBookings = await call("/api/bookings", { headers: authHeaders });
  const rejectedCustomerBooking = rejectedCustomerBookings.body.bookings.find(item => item.id === rejectionBooking.body.booking.id);
  assert.equal(rejectedCustomerBooking.reviewStatus, "rejected");
  assert.equal(rejectedCustomerBooking.rejectionReason, "Не удалось подтвердить документы клиента");
  const rejectedHistory = await call(`/api/admin/bookings/${rejectionBooking.body.booking.id}/history`, { headers: adminHeaders });
  assert.equal(rejectedHistory.body.history[0].toStatus, "rejected");
  assert.equal(rejectedHistory.body.history[0].reason, "Не удалось подтвердить документы клиента");


  const promo = await call("/api/admin/promos", {
    method: "POST",
    headers: { Authorization: `Bearer ${adminLogin.body.token}` },
    body: JSON.stringify({ code: "SAVE10", discountType: "percent", discountValue: 10, maxUses: 1, active: true })
  });
  assert.equal(promo.response.status, 201);

  const promoCarId = cars.body.cars[1].id;
  const promoStart = dateOffset(15), promoEnd = dateOffset(18);
  const promoCheck = await call("/api/promos/validate", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ code: "save10", carId: promoCarId, startDate: promoStart, endDate: promoEnd })
  });
  assert.equal(promoCheck.response.status, 200);
  assert.equal(promoCheck.body.discountAmount, Math.round(3 * cars.body.cars[1].pricePerDay * 0.1));

  const promoBooking = await call("/api/bookings", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      carId: promoCarId, startDate: promoStart, endDate: promoEnd,
      customerName: "Тестовый клиент", customerPhone: "+79990000000", promoCode: "SAVE10"
    })
  });
  assert.equal(promoBooking.response.status, 201);
  assert.equal(promoBooking.body.booking.promoCode, "SAVE10");
  assert.equal(promoBooking.body.booking.discountAmount, promoCheck.body.discountAmount);

  const usedPromo = await call("/api/admin/promos", { headers: adminHeaders });
  assert.equal(usedPromo.body.promos[0].usedCount, 1);
  const exhaustedPromo = await call("/api/promos/validate", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ code: "SAVE10", carId: promoCarId, startDate: dateOffset(22), endDate: dateOffset(25) })
  });
  assert.equal(exhaustedPromo.response.status, 400);

  const cancelPromoBooking = await call(`/api/bookings/${promoBooking.body.booking.id}/cancel`, {
    method: "PATCH", headers: authHeaders, body: JSON.stringify({})
  });
  assert.equal(cancelPromoBooking.response.status, 200);
  const releasedPromo = await call("/api/admin/promos", { headers: adminHeaders });
  assert.equal(releasedPromo.body.promos[0].usedCount, 0);

  const dailyExtra = await call("/api/admin/extras", {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ code: "CHILD_SEAT", name: "Детское кресло", description: "Кресло для ребёнка", priceType: "daily", price: 300, active: true })
  });
  assert.equal(dailyExtra.response.status, 201);

  const fixedExtra = await call("/api/admin/extras", {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ code: "DELIVERY", name: "Доставка автомобиля", description: "Подача автомобиля по адресу", priceType: "fixed", price: 1000, active: true })
  });
  assert.equal(fixedExtra.response.status, 201);

  const publicExtras = await call("/api/extras");
  assert.equal(publicExtras.response.status, 200);
  assert.equal(publicExtras.body.extras.length, 2);

  const extraCarId = cars.body.cars[2].id;
  const extraStart = dateOffset(26), extraEnd = dateOffset(28);
  const extraBooking = await call("/api/bookings", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      carId: extraCarId, startDate: extraStart, endDate: extraEnd,
      customerName: "Тестовый клиент", customerPhone: "+79990000000",
      extras: [{ serviceId: dailyExtra.body.id, quantity: 1 }, { serviceId: fixedExtra.body.id, quantity: 1 }]
    })
  });
  assert.equal(extraBooking.response.status, 201);
  assert.equal(extraBooking.body.booking.extrasTotal, 1600);
  assert.equal(extraBooking.body.booking.totalPrice, 2 * cars.body.cars[2].pricePerDay + 1600);

  const customerBookings = await call("/api/bookings", { headers: authHeaders });
  const storedExtraBooking = customerBookings.body.bookings.find(item => item.id === extraBooking.body.booking.id);
  assert.equal(storedExtraBooking.extras.length, 2);
  assert.equal(storedExtraBooking.extrasTotal, 1600);

  const deactivateExtra = await call("/api/admin/extras/" + fixedExtra.body.id, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ active: false })
  });
  assert.equal(deactivateExtra.response.status, 200);
  const inactiveExtraBooking = await call("/api/bookings", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      carId: extraCarId, startDate: dateOffset(30), endDate: dateOffset(32),
      customerName: "Тестовый клиент", customerPhone: "+79990000000",
      extras: [{ serviceId: fixedExtra.body.id, quantity: 1 }]
    })
  });
  assert.equal(inactiveExtraBooking.response.status, 400);

  const longCarId = cars.body.cars[3].id;
  const longCar = (await call("/api/admin/cars", { headers: adminHeaders })).body.cars.find(car => car.id === longCarId);
  const weeklyRate = Math.max(1, longCar.pricePerDay - 100), fortnightRate = Math.max(1, longCar.pricePerDay - 200);
  const configuredRates = await call(`/api/admin/cars/${longCarId}`, {
    method: "PUT", headers: adminHeaders,
    body: JSON.stringify({name:longCar.name,year:longCar.year,class:longCar.class,pricePerDay:longCar.pricePerDay,price7To13:weeklyRate,price14Plus:fortnightRate,transmission:longCar.transmission,fuel:longCar.fuel,seats:longCar.seats,imageUrl:longCar.imageUrl,active:longCar.active})
  });
  assert.equal(configuredRates.response.status, 200);
  const legacyPricingRules = await call("/api/pricing/long-rental-rules");
  assert.equal(legacyPricingRules.response.status, 404, "global percentage tariff rules are not exposed");

  const weekStart = dateOffset(45), weekEnd = dateOffset(52);
  const weekBooking = await call("/api/bookings", {method:"POST",headers:authHeaders,body:JSON.stringify({carId:longCarId,startDate:weekStart,endDate:weekEnd,customerName:"Тестовый клиент",customerPhone:"+79990000000"})});
  assert.equal(weekBooking.response.status,201);
  assert.equal(weekBooking.body.booking.pricePerDay,weeklyRate);
  assert.equal(weekBooking.body.booking.longRentalDiscount,7*(longCar.pricePerDay-weeklyRate));
  assert.equal(weekBooking.body.booking.totalPrice,7*weeklyRate);
  const cancelWeekBooking = await call("/api/admin/bookings/" + weekBooking.body.booking.id + "/status", { method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "cancelled" }) });
  assert.equal(cancelWeekBooking.response.status, 200);

  const longStart = dateOffset(60), longEnd = dateOffset(74);
  const longBooking = await call("/api/bookings", {method:"POST",headers:authHeaders,body:JSON.stringify({carId:longCarId,startDate:longStart,endDate:longEnd,customerName:"Тестовый клиент",customerPhone:"+79990000000"})});
  assert.equal(longBooking.response.status,201);
  assert.equal(longBooking.body.booking.pricePerDay,fortnightRate);
  assert.equal(longBooking.body.booking.longRentalDiscount,14*(longCar.pricePerDay-fortnightRate));
  assert.equal(longBooking.body.booking.totalPrice,14*fortnightRate);

  const holdCarId = cars.body.cars[4].id;
  const holdStart = dateOffset(100), holdEnd = dateOffset(103);
  const temporaryHold = await call("/api/bookings", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      carId: holdCarId, startDate: holdStart, endDate: holdEnd,
      customerName: "Тестовый клиент", customerPhone: "+79990000000"
    })
  });
  assert.equal(temporaryHold.response.status, 201);
  const holdExpiryMs = Date.parse(temporaryHold.body.booking.holdExpiresAt);
  assert.ok(holdExpiryMs - Date.now() > 3.9 * 60 * 60 * 1000 && holdExpiryMs - Date.now() <= 4.1 * 60 * 60 * 1000,
    "new document-review requests must expose a four-hour hold deadline");
  const testDb = new Database(path.join(directory, "test.sqlite"));
  testDb.prepare("UPDATE bookings SET created_at=? WHERE id=?")
    .run(new Date(Date.now() - 4 * 60 * 60 * 1000 - 60_000).toISOString().slice(0, 19).replace("T", " "), temporaryHold.body.booking.id);
  testDb.close();
  const afterHoldExpiry = await call("/api/bookings", { headers: authHeaders });
  const expiredHold = afterHoldExpiry.body.bookings.find(item => item.id === temporaryHold.body.booking.id);
  assert.equal(expiredHold.status, "cancelled", "an unreviewed booking must be cancelled after four hours");
  const releasedCarBooking = await call("/api/bookings", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      carId: holdCarId, startDate: holdStart, endDate: holdEnd,
      customerName: "Тестовый клиент", customerPhone: "+79990000000"
    })
  });
  assert.equal(releasedCarBooking.response.status, 201, "the car must become bookable again after the four-hour hold expires");

  const temporaryCredential = "ci-only-staff-secret";
  const createStaff = async (name, email, phone, staffRole) => {
    const created = await call("/api/admin/staff", {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({ name, email, phone, password: temporaryCredential, staffRole })
    });
    assert.equal(created.response.status, 201);
    const login = await call("/api/auth/login", {
      method: "POST", body: JSON.stringify({ phone, password: temporaryCredential, remember: false })
    });
    assert.equal(login.response.status, 200);
    assert.equal(login.body.apiReturnedToken, false);
    assert.equal(login.body.user.staffRole, staffRole);
    assert.equal(login.body.user.mustChangePassword, true);
    const temporaryHeaders = { Authorization: "Bearer " + login.body.token };
    assert.equal((await call("/api/admin/overview", { headers: temporaryHeaders })).response.status, 403);
    const changed = await call("/api/auth/change-password", {
      method: "POST", headers: temporaryHeaders,
      body: JSON.stringify({ currentPassword: temporaryCredential, newPassword: "staff-first-login-password-456" })
    });
    assert.equal(changed.response.status, 200);
    assert.equal(changed.body.user.mustChangePassword, false);
    assert.equal(changed.body.user.staffRole, staffRole);
    assert.equal((await call("/api/auth/me", { headers: temporaryHeaders })).response.status, 401);
    const headers = { Cookie: changed.body.token, "X-TopAvto-Portal": "staff", Origin: tenantOrigin, Host: tenantHost };
    for (const endpoint of ["/api/admin/overview","/api/admin/payments","/api/admin/maintenance","/api/admin/staff","/api/admin/audit"]) {
      const result = await call(endpoint, { headers });
      assert.equal(result.response.status, 200, staffRole + " must have full access to " + endpoint + ": " + JSON.stringify(result.body));
    }
    return { id: created.body.staff.id, headers };
  };

  const weakStaffPassword = await call("/api/admin/staff", {
    method: "POST", headers: adminHeaders,
    body: JSON.stringify({ name: "Слабый пароль", email: "weak-staff@example.test", phone: "+79990000101", password: "short123", staffRole: "manager" })
  });
  assert.equal(weakStaffPassword.response.status, 400);
  const legacyRoleRejected = await call("/api/admin/staff", {
    method: "POST", headers: adminHeaders,
    body: JSON.stringify({ name: "Старая роль", email: "legacy-role@example.test", phone: "+79990000102", password: temporaryCredential, staffRole: "operator" })
  });
  assert.equal(legacyRoleRejected.response.status, 400);

  const ownerAccount = await createStaff("Владелец тест", "owner@example.test", "+79990000103", "owner");
  const manager = await createStaff("Управляющий тест", "manager@example.test", "+79990000104", "manager");

  // Both account types can manage staff and each other; no permission hierarchy remains.
  const ownerStaffList = await call("/api/admin/staff", { headers: ownerAccount.headers });
  assert.equal(ownerStaffList.response.status, 200);
  assert.ok(ownerStaffList.body.staff.some(item => item.staffRole === "manager"));
  assert.ok(ownerStaffList.body.staff.some(item => item.staffRole === "owner" && item.phone === "+79990000103"));
  const ownerCreatesManager = await call("/api/admin/staff", {
    method: "POST", headers: ownerAccount.headers,
    body: JSON.stringify({ name: "Дополнительный управляющий", email: "manager-two@example.test", phone: "+79990000105", password: temporaryCredential, staffRole: "manager" })
  });
  assert.equal(ownerCreatesManager.response.status, 201);
  const managerCreatesOwner = await call("/api/admin/staff", {
    method: "POST", headers: manager.headers,
    body: JSON.stringify({ name: "Второй владелец", email: "owner-two@example.test", phone: "+79990000106", password: temporaryCredential, staffRole: "owner" })
  });
  assert.equal(managerCreatesOwner.response.status, 201);

  const staffBeforeStatusChange = await call("/api/admin/staff", { headers: ownerAccount.headers });
  assert.equal(staffBeforeStatusChange.response.status, 200);
  assert.equal(staffBeforeStatusChange.body.staff.find(item => item.id === manager.id).isActive, true);
  const disabledStaff = await call("/api/admin/staff/" + manager.id + "/status", {
    method: "PATCH", headers: ownerAccount.headers, body: JSON.stringify({ active: false })
  });
  assert.equal(disabledStaff.response.status, 200);
  assert.equal(disabledStaff.body.sessionsRevoked, true);
  assert.equal((await call("/api/auth/me", { headers: manager.headers })).response.status, 401);
  const disabledLogin = await call("/api/auth/login", {
    method: "POST", body: JSON.stringify({ email: "manager@example.test", password: "staff-first-login-password-456", remember: false })
  });
  assert.equal(disabledLogin.response.status, 403);
  const enabledStaff = await call("/api/admin/staff/" + manager.id + "/status", {
    method: "PATCH", headers: ownerAccount.headers, body: JSON.stringify({ active: true })
  });
  assert.equal(enabledStaff.response.status, 200);
  const managerRelogin = await call("/api/auth/login", {
    method: "POST", body: JSON.stringify({ email: "manager@example.test", password: "staff-first-login-password-456", remember: false })
  });
  assert.equal(managerRelogin.response.status, 200);
  assert.equal(managerRelogin.body.user.staffRole, "manager");
  const managerReloginHeaders = { Cookie: managerRelogin.body.token, "X-TopAvto-Portal": "staff", Origin: tenantOrigin, Host: tenantHost };
  const roleChange = await call("/api/admin/staff/" + manager.id + "/role", {
    method: "PATCH", headers: ownerAccount.headers, body: JSON.stringify({ staffRole: "owner" })
  });
  assert.equal(roleChange.response.status, 200);
  assert.equal(roleChange.body.sessionsRevoked, true);
  assert.equal(roleChange.body.revocationScope, "all_user_sessions");
  assert.equal((await call("/api/auth/me", { headers: managerReloginHeaders })).response.status, 401);
  const changedRoleLogin = await call("/api/auth/login", {
    method: "POST", body: JSON.stringify({ email: "manager@example.test", password: "staff-first-login-password-456", remember: false })
  });
  assert.equal(changedRoleLogin.response.status, 200);
  assert.equal(changedRoleLogin.body.user.tenantRole, "owner");
  const customerCannotManageStaff = await call("/api/admin/staff", { headers: authHeaders });
  assert.equal(customerCannotManageStaff.response.status, 403);

  const maintenance = await call("/api/admin/maintenance", {
    method: "POST",
    headers: { Authorization: `Bearer ${adminLogin.body.token}` },
    body: JSON.stringify({
      carId, type: "Плановое ТО", description: "Замена масла и фильтров",
      dueDate: dateOffset(20), odometerKm: 45000, cost: 6500
    })
  });
  assert.equal(maintenance.response.status, 201);

  const maintenanceList = await call("/api/admin/maintenance", {
    headers: { Authorization: `Bearer ${adminLogin.body.token}` }
  });
  assert.equal(maintenanceList.response.status, 200);
  assert.equal(maintenanceList.body.maintenance.length, 1);
  assert.equal(maintenanceList.body.maintenance[0].status, "planned");

  const invalidCompletionMileage = await call(`/api/admin/maintenance/${maintenance.body.id}/status`, {
    method: "PATCH", headers: adminHeaders,
    body: JSON.stringify({ status: "completed", completedOdometerKm: -1 })
  });
  assert.equal(invalidCompletionMileage.response.status, 400, "maintenance completion mileage must be within the valid range");
  const completed = await call(`/api/admin/maintenance/${maintenance.body.id}/status`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${adminLogin.body.token}` },
    body: JSON.stringify({ status: "completed", completedOdometerKm: 65000 })
  });
  assert.equal(completed.response.status, 200);
  assert.equal(completed.body.completedOdometerKm, 65000);
  const afterCompletion = await call("/api/admin/maintenance", {
    headers: { Authorization: `Bearer ${adminLogin.body.token}` }
  });
  assert.equal(afterCompletion.body.maintenance[0].status, "completed");
  assert.equal(afterCompletion.body.maintenance[0].completedOdometerKm, 65000);

  const dueSoonMaintenance = await call("/api/admin/maintenance", {
    method: "POST", headers: adminHeaders,
    body: JSON.stringify({ carId: cars.body.cars[1].id, type: "Замена фильтров", description: "Плановое обслуживание через несколько дней", dueDate: dateOffset(3), cost: 1200 })
  });
  assert.equal(dueSoonMaintenance.response.status, 201);
  const overdueMaintenance = await call("/api/admin/maintenance", {
    method: "POST", headers: adminHeaders,
    body: JSON.stringify({ carId: cars.body.cars[2].id, type: "Диагностика", description: "Просроченное обслуживание", dueDate: dateOffset(-2), cost: 0 })
  });
  assert.equal(overdueMaintenance.response.status, 201);
  const maintenanceAlerts = await call("/api/admin/maintenance/alerts?withinDays=7", { headers: adminHeaders });
  assert.equal(maintenanceAlerts.response.status, 200);
  assert.equal(maintenanceAlerts.body.counts.overdue, 1);
  assert.equal(maintenanceAlerts.body.counts.dueSoon, 1);
  assert.ok(maintenanceAlerts.body.alerts.some(a => a.id === dueSoonMaintenance.body.id && a.alertType === "due_soon"));
  assert.ok(maintenanceAlerts.body.alerts.some(a => a.id === overdueMaintenance.body.id && a.alertType === "overdue"));
  assert.equal((await call("/api/admin/maintenance/alerts?withinDays=31", { headers: adminHeaders })).response.status, 400);
  assert.equal((await call("/api/admin/maintenance/alerts", { headers: authHeaders })).response.status, 403);
  const mechanicNotificationsBefore = await call("/api/notifications", { headers: ownerAccount.headers });
  const maintenanceNotificationCount = mechanicNotificationsBefore.body.notifications.filter(n => n.title.includes("техническое обслуживание")).length;
  assert.equal(maintenanceNotificationCount, 2);
  await call("/api/admin/maintenance/alerts?withinDays=7", { headers: adminHeaders });
  const mechanicNotificationsAfter = await call("/api/notifications", { headers: ownerAccount.headers });
  assert.equal(mechanicNotificationsAfter.body.notifications.filter(n => n.title.includes("техническое обслуживание")).length, 2);
  const unreadMaintenanceNotification = mechanicNotificationsAfter.body.notifications.find(n => !n.readAt && n.title.includes("техническое обслуживание"));
  assert.ok(unreadMaintenanceNotification);
  const markNotificationRead = await call(`/api/notifications/${unreadMaintenanceNotification.id}/read`, {
    method: "PATCH", headers: ownerAccount.headers, body: JSON.stringify({})
  });
  assert.equal(markNotificationRead.response.status, 200);
  const notificationsAfterRead = await call("/api/notifications", { headers: ownerAccount.headers });
  assert.ok(notificationsAfterRead.body.notifications.find(n => n.id === unreadMaintenanceNotification.id).readAt);

  const overlappingMaintenance = await call("/api/admin/maintenance", {
    method: "POST",
    headers: { Authorization: `Bearer ${adminLogin.body.token}` },
    body: JSON.stringify({
      carId, type: "Плановый ремонт", description: "Не должно пересекать бронь",
      dueDate: dateOffset(11), endDate: dateOffset(12), blocksBooking: true, cost: 0
    })
  });
  assert.equal(overlappingMaintenance.response.status, 409);

  const blockedMaintenance = await call("/api/admin/maintenance", {
    method: "POST",
    headers: { Authorization: `Bearer ${adminLogin.body.token}` },
    body: JSON.stringify({
      carId, type: "Ремонт подвески", description: "Автомобиль временно недоступен",
      dueDate: dateOffset(40), endDate: dateOffset(43), blocksBooking: true, cost: 12000
    })
  });
  assert.equal(blockedMaintenance.response.status, 201);

  const maintenanceAvailability = await call(`/api/cars/${carId}/availability?from=${dateOffset(35)}&to=${dateOffset(50)}`);
  assert.equal(maintenanceAvailability.response.status, 200);
  assert.ok(maintenanceAvailability.body.busy.some(period => period.source === "maintenance" && period.startDate === dateOffset(40) && period.endDate === dateOffset(43)));

  const bookingDuringMaintenance = await call("/api/bookings", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      carId, startDate: dateOffset(41), endDate: dateOffset(42),
      customerName: "Тестовый клиент", customerPhone: "+79990000000"
    })
  });
  assert.equal(bookingDuringMaintenance.response.status, 409);

  const invalidExpense = await call("/api/admin/expenses", {
    method: "POST",
    headers: { Authorization: `Bearer ${adminLogin.body.token}` },
    body: JSON.stringify({
      carId, category: "fuel", expenseDate: "2027-02-31",
      amount: 3000, description: "Некорректная дата"
    })
  });
  assert.equal(invalidExpense.response.status, 400);

  const expense = await call("/api/admin/expenses", {
    method: "POST",
    headers: { Authorization: `Bearer ${adminLogin.body.token}` },
    body: JSON.stringify({
      carId, category: "fuel", expenseDate: dateOffset(21),
      amount: 3000, description: "Тестовая заправка"
    })
  });
  assert.equal(expense.response.status, 201);

  const expenseList = await call(`/api/admin/expenses?from=${dateOffset(-1)}&to=${dateOffset(30)}`, {
    headers: { Authorization: `Bearer ${adminLogin.body.token}` }
  });
  assert.equal(expenseList.response.status, 200);
  assert.equal(expenseList.body.expenses.length, 1);
  assert.equal(expenseList.body.expenses[0].amount, 3000);

  const profitability = await call(`/api/admin/fleet-profitability?from=${dateOffset(-1)}&to=${dateOffset(30)}`, {
    headers: { Authorization: `Bearer ${adminLogin.body.token}` }
  });
  assert.equal(profitability.response.status, 200);
  const carProfit = profitability.body.items.find(item => item.carId === carId);
  assert.ok(carProfit);
  assert.equal(carProfit.maintenanceExpenses, 6500);
  assert.equal(carProfit.otherExpenses, 3000);
  assert.equal(carProfit.totalExpenses, 9500);
  assert.equal(carProfit.netProfit, -9500);
  assert.ok(Number.isInteger(carProfit.bookedDays) && carProfit.bookedDays >= 0);
  assert.ok(carProfit.utilizationPct >= 0 && carProfit.utilizationPct <= 100);
  assert.ok(profitability.body.periodDays >= 1);
  const profitabilityCsvResponse = await fetch(base + "/api/admin/finance-export/profitability?from=" + dateOffset(-1) + "&to=" + dateOffset(30), { headers: adminHeaders });
  assert.equal(profitabilityCsvResponse.status, 200);
  const profitabilityCsv = Buffer.from(await profitabilityCsvResponse.arrayBuffer()).toString("utf8");
  assert.ok(profitabilityCsv.includes("Дней занятости") && profitabilityCsv.includes("Загрузка, %"));
  const loyaltyConfig = await call("/api/admin/loyalty/settings", {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({ earnPercent: 5, maxRedeemPercent: 20 })
  });
  assert.equal(loyaltyConfig.response.status, 200);

  const documentRequirement = await call("/api/admin/settings/document-verification", {
    method: "PUT", headers: adminHeaders, body: JSON.stringify({ required: true })
  });
  assert.equal(documentRequirement.response.status, 200);

  for (const [documentType,filename] of [["passport","passport.pdf"],["driver_license","license.pdf"]]) {
    const profileDocument = new FormData();
    profileDocument.append("documentType", documentType);
    profileDocument.append("document", new Blob(["%PDF-1.4\nTest document\n%%EOF"], { type: "application/pdf" }), filename);
    const uploaded = await fetch(base + "/api/profile/documents", { method: "POST", headers: authHeaders, body: profileDocument });
    assert.equal(uploaded.status, 201);
  }

  const earnBooking = await call("/api/bookings", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      carId: cars.body.cars[9].id, startDate: dateOffset(100), endDate: dateOffset(103),
      customerName: "Тестовый клиент", customerPhone: "+79990000000"
    })
  });
  assert.equal(earnBooking.response.status, 201, `booking creation failed: ${JSON.stringify(earnBooking.body)}; server output: ${logs}`);

  const replacementPassport = new FormData();
  replacementPassport.append("documentType", "passport");
  replacementPassport.append("document", new Blob(["%PDF-1.4\nReplacement passport test\n%%EOF"], { type: "application/pdf" }), "replacement-passport.pdf");
  const bookingDocumentUpload = await fetch(base + `/api/bookings/${earnBooking.body.booking.id}/documents`, {
    method: "POST", headers: authHeaders, body: replacementPassport
  });
  assert.equal(bookingDocumentUpload.status, 201, "customer can attach a validated document to their own booking");

  const prematureContractSignature = await call(`/api/bookings/${earnBooking.body.booking.id}/signature`, {
    method: "POST", headers: authHeaders, body: JSON.stringify({ signerName: "Тестовый клиент", accepted: true })
  });
  assert.equal(prematureContractSignature.response.status, 409, "customer cannot accept a contract before admin approves the booking");
  const blockedCheckout = await call(`/api/bookings/${earnBooking.body.booking.id}/checkout`, {
    method: "POST", headers: authHeaders, body: JSON.stringify({})
  });
  assert.equal(blockedCheckout.response.status, 409);
  const handoverForm = new FormData();
  handoverForm.append("eventType", "handover");
  handoverForm.append("odometerKm", "45000");
  handoverForm.append("fuelLevel", "80");
  handoverForm.append("conditionNotes", "Документы ещё не одобрены");
  handoverForm.append("signedBy", "Тестовый сотрудник");
  handoverForm.append("signatureText", "Тестовый сотрудник");
  handoverForm.append("signatureData", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=");
  handoverForm.append("damageMarks", "[]");
  const blockedHandover = await fetch(base + `/api/admin/bookings/${earnBooking.body.booking.id}/inspection`, {
    method: "POST", headers: adminHeaders, body: handoverForm
  });
  assert.equal(blockedHandover.status, 409);

  const bookingDocuments = await call("/api/admin/documents", { headers: adminHeaders });
  const docsForBooking = bookingDocuments.body.documents.filter(doc => doc.bookingId === earnBooking.body.booking.id);
  assert.equal(docsForBooking.length, 2);
  assert.ok(docsForBooking.every(doc => doc.status === "pending"));
  for (const doc of docsForBooking) {
    const privateDocument = await fetch(base + `/api/admin/documents/${doc.id}/file`, { headers: adminHeaders });
    assert.equal(privateDocument.status, 200);
    assert.match(privateDocument.headers.get("content-disposition") || "", /^inline;/);
    assert.equal(privateDocument.headers.get("cache-control"), "private, no-store");
    assert.equal(privateDocument.headers.get("x-content-type-options"), "nosniff");
    const customerDocumentAccess = await fetch(base + `/api/admin/documents/${doc.id}/file`, { headers: authHeaders });
    assert.equal(customerDocumentAccess.status, 403, "customers cannot download private identity documents");
    const approved = await call(`/api/admin/documents/${doc.id}/review`, {
      method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "approved", note: "" })
    });
    assert.equal(approved.response.status, 200);
  }
  const confirmEarnBooking = await call(`/api/admin/bookings/${earnBooking.body.booking.id}/status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "confirmed" })
  });
  assert.equal(confirmEarnBooking.response.status, 200);
  assert.equal(confirmEarnBooking.body.reviewStatus, "approved");
  const acceptedContract = await call(`/api/bookings/${earnBooking.body.booking.id}/signature`, {
    method: "POST", headers: authHeaders, body: JSON.stringify({ signerName: "Тестовый клиент", accepted: true })
  });
  assert.equal(acceptedContract.response.status, 200);
  assert.ok(acceptedContract.body.signedAt);
  const adminBookingsWithSignature = await call("/api/admin/bookings", { headers: adminHeaders });
  const signedAdminBooking = adminBookingsWithSignature.body.bookings.find(item => item.id === earnBooking.body.booking.id);
  assert.equal(signedAdminBooking.contractSignerName, "Тестовый клиент");
  assert.ok(signedAdminBooking.contractSignedAt);
  const customerBookingsWithSignature = await call("/api/bookings", { headers: authHeaders });
  const signedCustomerBooking = customerBookingsWithSignature.body.bookings.find(item => item.id === earnBooking.body.booking.id);
  assert.equal(signedCustomerBooking.contractSignerName, "Тестовый клиент");
  assert.ok(signedCustomerBooking.contractSignedAt);

  const depositCreate = await call(`/api/admin/bookings/${earnBooking.body.booking.id}/deposit`, {
    method: "POST", headers: adminHeaders, body: JSON.stringify({ amount: 15000, note: "Залог при выдаче" })
  });
  assert.equal(depositCreate.response.status, 201);
  assert.equal(depositCreate.body.status, "awaiting");
  const duplicateDeposit = await call(`/api/admin/bookings/${earnBooking.body.booking.id}/deposit`, {
    method: "POST", headers: adminHeaders, body: JSON.stringify({ amount: 15000 })
  });
  assert.equal(duplicateDeposit.response.status, 409, "one deposit record per booking");
  const invalidDepositTransition = await call(`/api/admin/deposits/${depositCreate.body.id}/status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "returned", note: "Вернули" })
  });
  assert.equal(invalidDepositTransition.response.status, 409, "deposit cannot be returned before it is received");
  const markDepositHeld = await call(`/api/admin/deposits/${depositCreate.body.id}/status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "held" })
  });
  assert.equal(markDepositHeld.response.status, 200);
  const missingDepositNote = await call(`/api/admin/deposits/${depositCreate.body.id}/status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "returned" })
  });
  assert.equal(missingDepositNote.response.status, 400, "return or retention requires a note");
  const returnDeposit = await call(`/api/admin/deposits/${depositCreate.body.id}/status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "returned", note: "Залог возвращён при возврате авто" })
  });
  assert.equal(returnDeposit.response.status, 200);
  const depositList = await call("/api/admin/deposits", { headers: adminHeaders });
  assert.equal(depositList.response.status, 200);
  assert.equal(depositList.body.deposits.find(item => item.id === depositCreate.body.id).status, "returned");
  const financeSummary = await call("/api/admin/finance-summary?from=" + dateOffset(-2) + "&to=" + dateOffset(60), { headers: adminHeaders });
  assert.equal(financeSummary.response.status, 200);
  assert.equal(financeSummary.body.deposits.returned, 15000);
  const financeReconciliation = await call("/api/admin/finance-reconciliation?from=" + dateOffset(-2) + "&to=" + dateOffset(60), { headers: adminHeaders });
  assert.equal(financeReconciliation.response.status, 200);
  assert.equal(financeReconciliation.body.totals.overdueDeposits, 0);
  assert.ok(Array.isArray(financeReconciliation.body.alerts));
  const invalidFinancePeriod = await call("/api/admin/finance-reconciliation?from=2026-99-99&to=2026-99-99", { headers: adminHeaders });
  assert.equal(invalidFinancePeriod.response.status, 400, "reconciliation rejects invalid date ranges");
  const depositCsvResponse = await fetch(base + "/api/admin/finance-export/deposits?from=" + dateOffset(-2) + "&to=" + dateOffset(60), {
    headers: { Cookie: adminHeaders.Cookie, "X-TopAvto-Portal": "staff", Origin: tenantOrigin, Host: tenantHost }
  });
  assert.equal(depositCsvResponse.status, 200);
  assert.match(depositCsvResponse.headers.get("content-type") || "", /text\/csv/);
  const depositCsvBytes = Buffer.from(await depositCsvResponse.arrayBuffer());
  assert.deepEqual([...depositCsvBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], "CSV export includes UTF-8 BOM for spreadsheet compatibility");
  const depositCsv = depositCsvBytes.toString("utf8");
  assert.match(depositCsv, /ID залога/);
  assert.match(depositCsv, /Залог возвращён при возврате авто/);
  const summaryCsvResponse = await fetch(base + "/api/admin/finance-export/summary?from=" + dateOffset(-2) + "&to=" + dateOffset(60), {
    headers: { Cookie: adminHeaders.Cookie, "X-TopAvto-Portal": "staff", Origin: tenantOrigin }
  });
  assert.equal(summaryCsvResponse.status, 200);
  assert.match(await summaryCsvResponse.text(), /Операционный результат/);
  const unauthorizedFinanceExport = await fetch(base + "/api/admin/finance-export/payments?from=" + dateOffset(-2) + "&to=" + dateOffset(60));
  assert.equal(unauthorizedFinanceExport.status, 401, "finance exports require staff authentication");


  const checkoutAfterApproval = await call(`/api/bookings/${earnBooking.body.booking.id}/checkout`, {
    method: "POST", headers: authHeaders, body: JSON.stringify({})
  });
  assert.equal(checkoutAfterApproval.response.status, 201);
  const checkout = checkoutAfterApproval;
  const notificationPayload = {
    TerminalKey: "test-terminal", PaymentId: mockPaymentId,
    Amount: earnBooking.body.booking.totalPrice * 100, Status: "CONFIRMED", Success: true
  };
  const tokenValues = Object.entries(notificationPayload).map(([key,value])=>[key,String(value)]);
  tokenValues.push(["Password","test-password"]);
  tokenValues.sort(([a],[b])=>a.localeCompare(b));
  notificationPayload.Token = crypto.createHash("sha256").update(tokenValues.map(([,value])=>value).join(""),"utf8").digest("hex");
  const notification = await call("/api/payments/tbank/notification", {
    method: "POST", body: JSON.stringify(notificationPayload)
  });
  assert.equal(notification.response.status, 200);

  const refundBooking = await call("/api/bookings", {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({
      carId: cars.body.cars[7].id, startDate: dateOffset(120), endDate: dateOffset(123),
      customerName: "Тестовый клиент", customerPhone: "+79990000000"
    })
  });
  assert.equal(refundBooking.response.status, 201);
  const refundBookingDocuments = await call("/api/admin/documents", { headers: adminHeaders });
  const refundDocs = refundBookingDocuments.body.documents.filter(doc => doc.bookingId === refundBooking.body.booking.id);
  assert.equal(refundDocs.length, 2);
  for (const doc of refundDocs) {
    const approved = await call(`/api/admin/documents/${doc.id}/review`, {
      method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "approved", note: "Документы проверены" })
    });
    assert.equal(approved.response.status, 200);
  }
  const confirmRefundBooking = await call(`/api/admin/bookings/${refundBooking.body.booking.id}/status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "confirmed" })
  });
  assert.equal(confirmRefundBooking.response.status, 200);

  const refundCheckout = await call(`/api/bookings/${refundBooking.body.booking.id}/checkout`, {
    method: "POST", headers: authHeaders, body: JSON.stringify({})
  });
  assert.equal(refundCheckout.response.status, 201);
  const refundNotificationPayload = {
    TerminalKey: "test-terminal", PaymentId: "900002",
    Amount: refundBooking.body.booking.totalPrice * 100, Status: "CONFIRMED", Success: true
  };
  const refundTokenValues = Object.entries(refundNotificationPayload).map(([key,value])=>[key,String(value)]);
  refundTokenValues.push(["Password","test-password"]);
  refundTokenValues.sort(([a],[b])=>a.localeCompare(b));
  refundNotificationPayload.Token = crypto.createHash("sha256").update(refundTokenValues.map(([,value])=>value).join(""),"utf8").digest("hex");
  const refundNotification = await call("/api/payments/tbank/notification", {
    method: "POST", body: JSON.stringify(refundNotificationPayload)
  });
  assert.equal(refundNotification.response.status, 200);

  const paidPaymentId = refundCheckout.body.paymentId;
  assert.ok(paidPaymentId);
  const refundTotal = refundBooking.body.booking.totalPrice;
  const revenueBeforeRefund = await call("/api/admin/overview", { headers: adminHeaders });
  const firstRefund = await call(`/api/admin/payments/${paidPaymentId}/refunds`, {
    method: "POST", headers: adminHeaders,
    body: JSON.stringify({ amount: 500, reason: "Корректировка стоимости аренды" })
  });
  assert.equal(firstRefund.response.status, 201);
  const excessiveRefund = await call(`/api/admin/payments/${paidPaymentId}/refunds`, {
    method: "POST", headers: adminHeaders,
    body: JSON.stringify({ amount: refundTotal, reason: "Сумма сверх остатка" })
  });
  assert.equal(excessiveRefund.response.status, 409);
  const approvedRefund = await call(`/api/admin/refunds/${firstRefund.body.id}/status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "approved" })
  });
  assert.equal(approvedRefund.response.status, 200);
  const missingProviderId = await call(`/api/admin/refunds/${firstRefund.body.id}/status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "processed" })
  });
  assert.equal(missingProviderId.response.status, 400);
  const processedPartialRefund = await call(`/api/admin/refunds/${firstRefund.body.id}/status`, {
    method: "PATCH", headers: adminHeaders,
    body: JSON.stringify({ status: "processed", providerRefundId: "RF-TEST-PARTIAL-1" })
  });
  assert.equal(processedPartialRefund.response.status, 200);
  const partialPayment = await call("/api/admin/payments", { headers: adminHeaders });
  const partialRow = partialPayment.body.payments.find(p => p.id === paidPaymentId);
  assert.equal(partialRow.status, "paid");
  assert.equal(partialRow.refundedAmount, 500);
  assert.equal(partialRow.refundableAmount, refundTotal - 500);
  const revenueAfterPartialRefund = await call("/api/admin/overview", { headers: adminHeaders });
  assert.equal(revenueAfterPartialRefund.body.bookings.paidRevenue, revenueBeforeRefund.body.bookings.paidRevenue - 500);

  const finalRefundAmount = refundTotal - 500;
  assert.equal((await call(`/api/bookings/${refundBooking.body.booking.id}/cancel`, {
    method: "PATCH", headers: authHeaders, body: JSON.stringify({})
  })).response.status, 409);
  const cancellationRequest = await call(`/api/bookings/${refundBooking.body.booking.id}/cancellation-request`, {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ reason: "Изменились планы поездки" })
  });
  assert.equal(cancellationRequest.response.status, 201);
  const duplicateCancellationRequest = await call(`/api/bookings/${refundBooking.body.booking.id}/cancellation-request`, {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ reason: "Повторный запрос" })
  });
  assert.equal(duplicateCancellationRequest.response.status, 409);
  const customerBookingsAfterRequest = await call("/api/bookings", { headers: authHeaders });
  assert.equal(customerBookingsAfterRequest.body.bookings.find(b => b.id === refundBooking.body.booking.id).cancellationRequestStatus, "requested");
  assert.equal((await call("/api/admin/cancellation-requests", { headers: ownerAccount.headers })).response.status, 200);
  const adminCancellationRequests = await call("/api/admin/cancellation-requests", { headers: adminHeaders });
  assert.equal(adminCancellationRequests.response.status, 200);
  assert.ok(adminCancellationRequests.body.requests.some(r => r.id === cancellationRequest.body.id && r.status === "requested"));
  const approvedCancellation = await call(`/api/admin/cancellation-requests/${cancellationRequest.body.id}/status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "approved", note: "Согласовано менеджером" })
  });
  assert.equal(approvedCancellation.response.status, 200);
  assert.equal(approvedCancellation.body.refundAmount, finalRefundAmount);
  assert.ok(approvedCancellation.body.refundRequestId);
  const cancelledBooking = await call("/api/bookings", { headers: authHeaders });
  assert.equal(cancelledBooking.body.bookings.find(b => b.id === refundBooking.body.booking.id).status, "cancelled");
  assert.equal(cancelledBooking.body.bookings.find(b => b.id === refundBooking.body.booking.id).cancellationRequestStatus, "approved");
  const finalRefund = { body: { id: approvedCancellation.body.refundRequestId } };
  assert.equal((await call(`/api/admin/refunds/${finalRefund.body.id}/status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "approved" })
  })).response.status, 200);
  assert.equal((await call(`/api/admin/refunds/${finalRefund.body.id}/status`, {
    method: "PATCH", headers: adminHeaders,
    body: JSON.stringify({ status: "processed", providerRefundId: "RF-TEST-FINAL-2" })
  })).response.status, 200);
  const fullyRefundedPayments = await call("/api/admin/payments", { headers: adminHeaders });
  const fullyRefundedRow = fullyRefundedPayments.body.payments.find(p => p.id === paidPaymentId);
  assert.equal(fullyRefundedRow.status, "refunded");
  assert.equal(fullyRefundedRow.refundedAmount, refundTotal);
  assert.equal(fullyRefundedRow.refundableAmount, 0);
  const refundLedger = await call("/api/admin/refunds", { headers: adminHeaders });
  assert.ok(refundLedger.body.refunds.some(r => r.id === firstRefund.body.id && r.status === "processed"));
  assert.ok(refundLedger.body.refunds.some(r => r.id === finalRefund.body.id && r.status === "processed"));

  const handoverPhotos = new FormData();
  handoverPhotos.append("eventType", "handover");
  handoverPhotos.append("odometerKm", "45000");
  handoverPhotos.append("fuelLevel", "80");
  handoverPhotos.append("conditionNotes", "Осмотр с двумя фотографиями");
  handoverPhotos.append("signedBy", "Тестовый сотрудник");
  handoverPhotos.append("signatureText", "Тестовый клиент");
  handoverPhotos.append("signatureData", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=");
  handoverPhotos.append("damageMarks", JSON.stringify([{x:420,y:210,kind:"scratch"},{x:620,y:680,kind:"dent"}]));
  handoverPhotos.append("inventory", JSON.stringify([{key:"second_key",present:true},{key:"spare_wheel",status:"not_applicable"},{key:"jack",status:"not_checked"}]));
  handoverPhotos.set("signedBy", "Тестовый клиент");
  const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0X8AAAAASUVORK5CYII=", "base64");
  handoverPhotos.append("photos", new Blob([tinyPng], { type: "image/png" }), "front.png");
  handoverPhotos.append("photos", new Blob([tinyPng], { type: "image/png" }), "side.png");
  const savedHandover = await fetch(base + `/api/admin/bookings/${earnBooking.body.booking.id}/inspection`, {
    method: "POST", headers: adminHeaders, body: handoverPhotos
  });
  assert.equal(savedHandover.status, 201);
  const operationsAfterPhotos = await call("/api/admin/operations", { headers: adminHeaders });
  const inspectedBooking = operationsAfterPhotos.body.operations.find(row => row.bookingId === earnBooking.body.booking.id);
  const handoverEvent = inspectedBooking.events.find(event => event.type === "handover");
  assert.equal(handoverEvent.photos.length, 2);
  assert.equal(handoverEvent.hasSignature, 1);
  assert.equal(JSON.parse(handoverEvent.damageMarks).length, 2);
  const handoverInventory=JSON.parse(handoverEvent.inventory);
  assert.deepEqual(handoverInventory.map(item=>item.status),["present","not_applicable","not_checked"],"new status values and legacy boolean inventory must be normalized");
  const handoverAct=await fetch(base+`/api/admin/bookings/${earnBooking.body.booking.id}/inspection-act/handover`,{headers:adminHeaders});
  assert.equal(handoverAct.status,200);
  const handoverActHtml=await handoverAct.text();
  assert.ok(handoverActHtml.includes("Акт приёма-передачи автомобиля"));
  assert.ok(handoverActHtml.includes("Царапина"));
  assert.ok(handoverActHtml.includes("Вмятина"));
  const customerActAccess=await call(`/api/admin/bookings/${earnBooking.body.booking.id}/inspection-act/handover`,{headers:authHeaders});
  assert.equal(customerActAccess.response.status,403);
  const protectedPhoto = await fetch(base + `/api/admin/vehicle-events/${handoverEvent.id}/photos/${handoverEvent.photos[0].id}`, { headers: adminHeaders });
  assert.equal(protectedPhoto.status, 200);
  assert.match(protectedPhoto.headers.get("content-type"), /image\/png/);
  const anonymousPhoto = await fetch(base + `/api/admin/vehicle-events/${handoverEvent.id}/photos/${handoverEvent.photos[0].id}`);
  assert.equal(anonymousPhoto.status, 401);

  const regressiveReturn = new FormData();
  regressiveReturn.append("eventType", "return");
  regressiveReturn.append("odometerKm", "44999");
  regressiveReturn.append("fuelLevel", "65");
  regressiveReturn.append("conditionNotes", "Проверка защиты пробега");
  regressiveReturn.append("signedBy", "Тестовый клиент");
  regressiveReturn.append("signatureText", "Тестовый клиент");
  regressiveReturn.append("signatureData", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=");
  regressiveReturn.append("damageMarks", "[]");
  regressiveReturn.append("inventory", "[]");
  const regressiveResponse = await fetch(base + `/api/admin/bookings/${earnBooking.body.booking.id}/inspection`, {
    method: "POST", headers: adminHeaders, body: regressiveReturn
  });
  assert.equal(regressiveResponse.status, 409);
  const regressiveBody = await regressiveResponse.json();
  assert.equal(regressiveBody.currentOdometerKm, 45000);
  assert.match(regressiveBody.error, /последнего зафиксированного показания/);

  const blockedNextBooking = await call("/api/bookings", { method: "POST", headers: authHeaders, body: JSON.stringify({ carId: earnBooking.body.booking.carId, startDate: dateOffset(103), endDate: dateOffset(106), customerName: "Тестовый клиент", customerPhone: "+79990000000" }) });
  assert.equal(blockedNextBooking.response.status, 409);
  assert.match(blockedNextBooking.body.error, /ещё не возвращён/);
  const availabilityWhileOut = await call("/api/cars/" + earnBooking.body.booking.carId + "/availability?from=" + dateOffset(103) + "&to=" + dateOffset(110));
  assert.ok(availabilityWhileOut.body.busy.some(item => item.source === "overdue_return" && item.bookingId === earnBooking.body.booking.id));

  const returnPhotos = new FormData();
  returnPhotos.append("eventType", "return");
  returnPhotos.append("odometerKm", "45020");
  returnPhotos.append("fuelLevel", "65");
  returnPhotos.append("conditionNotes", "Осмотр при возврате");
  returnPhotos.append("signedBy", "Тестовый сотрудник");
  returnPhotos.append("signatureText", "Тестовый клиент");
  returnPhotos.append("signatureData", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=");
  returnPhotos.append("damageMarks", "[]");
  returnPhotos.append("inventory", JSON.stringify([{key:"second_key",status:"missing"},{key:"spare_wheel",status:"not_applicable"},{key:"jack",status:"not_checked"}]));
  returnPhotos.set("signedBy", "Тестовый клиент");
  returnPhotos.append("photos", new Blob([tinyPng], { type: "image/png" }), "return.png");
  const savedReturn = await fetch(base + `/api/admin/bookings/${earnBooking.body.booking.id}/inspection`, {
    method: "POST", headers: adminHeaders, body: returnPhotos
  });
  assert.equal(savedReturn.status, 201);
  const availabilityAfterReturn = await call("/api/cars/" + earnBooking.body.booking.carId + "/availability?from=" + dateOffset(103) + "&to=" + dateOffset(110));
  assert.ok(!availabilityAfterReturn.body.busy.some(item => item.source === "overdue_return" && item.bookingId === earnBooking.body.booking.id));
  const operationsAfterReturn = await call("/api/admin/operations", { headers: adminHeaders });
  const returnEvent = operationsAfterReturn.body.operations.find(row => row.bookingId === earnBooking.body.booking.id).events.find(event => event.type === "return");
  assert.equal(returnEvent.photos.length, 1);
  assert.equal(returnEvent.hasSignature, 1);
  assert.deepEqual(JSON.parse(returnEvent.inventory).map(item=>item.status),["missing","not_applicable","not_checked"]);
  const returnAct=await fetch(base+`/api/admin/bookings/${earnBooking.body.booking.id}/inspection-act/return`,{headers:adminHeaders});
  assert.equal(returnAct.status,200);

  assert.ok((await returnAct.text()).includes("Акт возврата автомобиля"));
  const comparisonReportResponse=await fetch(base+`/api/admin/bookings/${earnBooking.body.booking.id}/inspection-comparison`,{headers:adminHeaders});
  assert.equal(comparisonReportResponse.status,200);
  assert.match(comparisonReportResponse.headers.get("content-type")||"",/text\/html/);
  assert.equal(comparisonReportResponse.headers.get("cache-control"),"private, no-store");
  assert.equal(comparisonReportResponse.headers.get("x-content-type-options"),"nosniff");
  const comparisonReportHtml=await comparisonReportResponse.text();
  assert.ok(comparisonReportHtml.includes("Фотоотчёт выдачи и возврата"));
  assert.ok(comparisonReportHtml.includes("Осмотр при выдаче"));
  assert.ok(comparisonReportHtml.includes("Осмотр при возврате"));
  assert.ok(comparisonReportHtml.includes(`/api/admin/vehicle-events/${handoverEvent.id}/photos/`));
  assert.ok(comparisonReportHtml.includes("Комплектность автомобиля"));
  const customerComparisonReport=await call(`/api/admin/bookings/${earnBooking.body.booking.id}/inspection-comparison`,{headers:authHeaders});
  assert.equal(customerComparisonReport.response.status,403);
  const missingComparisonReport=await call("/api/admin/bookings/999999/inspection-comparison",{headers:adminHeaders});
  assert.equal(missingComparisonReport.response.status,404);
  const mileageMaintenance = await call("/api/admin/maintenance", {
    method: "POST", headers: adminHeaders,
    body: JSON.stringify({ carId: earnBooking.body.booking.carId, type: "Плановая замена масла", description: "Контроль по пробегу", dueDate: dateOffset(20), odometerKm: 45200, cost: 0 })
  });
  assert.equal(mileageMaintenance.response.status, 201);
  const mileageAlerts = await call("/api/admin/maintenance/alerts?withinDays=7&withinKm=500", { headers: adminHeaders });
  assert.ok(mileageAlerts.body.alerts.some(a => a.id === mileageMaintenance.body.id && a.alertType === "due_soon" && a.remainingKm === 180));
  const conditionHistory = await call(`/api/admin/vehicles/${earnBooking.body.booking.carId}/condition-history`, { headers: adminHeaders });
  assert.equal(conditionHistory.response.status, 200);
  assert.ok(conditionHistory.body.history.some(item => item.type === "inspection" && item.eventType === "handover"));
  assert.ok(conditionHistory.body.history.some(item => item.type === "inspection" && item.eventType === "return"));
  assert.ok(conditionHistory.body.history.some(item => item.type === "maintenance" && item.id === mileageMaintenance.body.id));
  assert.equal(conditionHistory.body.currentOdometer, 45020);
  const oldEventCorrection = await call("/api/admin/vehicle-events/" + handoverEvent.id + "/odometer-corrections", { method: "POST", headers: adminHeaders, body: JSON.stringify({ odometerKm: 45000, reason: "Исправление теста" }) });
  assert.equal(oldEventCorrection.response.status, 409);
  const lowerCorrection = await call("/api/admin/vehicle-events/" + returnEvent.id + "/odometer-corrections", { method: "POST", headers: adminHeaders, body: JSON.stringify({ odometerKm: 44999, reason: "Исправление теста" }) });
  assert.equal(lowerCorrection.response.status, 409);
  assert.equal(lowerCorrection.body.currentOdometerKm, 45000);
  const correctedOdometer = await call("/api/admin/vehicle-events/" + returnEvent.id + "/odometer-corrections", { method: "POST", headers: adminHeaders, body: JSON.stringify({ odometerKm: 45010, reason: "Опечатка при вводе пробега" }) });
  assert.equal(correctedOdometer.response.status, 200);
  assert.equal(correctedOdometer.body.previousOdometerKm, 45020);
  assert.equal(correctedOdometer.body.odometerKm, 45010);
  const updatedConditionHistory = await call("/api/admin/vehicles/" + earnBooking.body.booking.carId + "/condition-history", { headers: adminHeaders });
  assert.equal(updatedConditionHistory.body.currentOdometer, 45010);
  const correctedReturn = updatedConditionHistory.body.history.find(item => item.id === returnEvent.id);
  assert.equal(correctedReturn.odometerKm, 45010);
  assert.equal(correctedReturn.originalOdometerKm, 45020);
  assert.equal(correctedReturn.corrections[0].reason, "Опечатка при вводе пробега");
  const refreshedMileageAlerts = await call("/api/admin/maintenance/alerts?withinDays=7&withinKm=500", { headers: adminHeaders });
  assert.ok(refreshedMileageAlerts.body.alerts.some(a => a.id === mileageMaintenance.body.id && a.remainingKm === 190));
  const customerConditionHistory = await call(`/api/admin/vehicles/${earnBooking.body.booking.carId}/condition-history`, { headers: authHeaders });
  assert.equal(customerConditionHistory.response.status, 403);
  const missingConditionHistory = await call("/api/admin/vehicles/999999/condition-history", { headers: adminHeaders });
  assert.equal(missingConditionHistory.response.status, 404);


  const completedEarnBooking = await call(`/api/admin/bookings/${earnBooking.body.booking.id}/status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "completed" })
  });
  assert.equal(completedEarnBooking.response.status, 200);
  const loyaltyAfterEarn = await call("/api/loyalty", { headers: authHeaders });
  const earnedPoints = Math.floor(earnBooking.body.booking.totalPrice * 0.05);
  assert.equal(loyaltyAfterEarn.body.balance, earnedPoints);
  assert.ok(loyaltyAfterEarn.body.ledger.some(entry => entry.eventType === "earn"));

  const pointsToRedeem = Math.min(100, earnedPoints);
  const redeemBooking = await call("/api/bookings", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      carId: cars.body.cars[8].id, startDate: dateOffset(110), endDate: dateOffset(112),
      customerName: "Тестовый клиент", customerPhone: "+79990000000", loyaltyPoints: pointsToRedeem
    })
  });
  assert.equal(redeemBooking.response.status, 201);
  assert.equal(redeemBooking.body.booking.loyaltyPointsUsed, pointsToRedeem);
  assert.equal(redeemBooking.body.booking.loyaltyDiscount, pointsToRedeem);
  assert.equal(redeemBooking.body.booking.totalPrice, 2 * cars.body.cars[8].pricePerDay - pointsToRedeem);

  const loyaltyAfterRedeem = await call("/api/loyalty", { headers: authHeaders });
  assert.equal(loyaltyAfterRedeem.body.balance, earnedPoints - pointsToRedeem);
  const cancelRedeemBooking = await call(`/api/bookings/${redeemBooking.body.booking.id}/cancel`, {
    method: "PATCH", headers: authHeaders, body: JSON.stringify({})
  });
  assert.equal(cancelRedeemBooking.response.status, 200);
  const loyaltyAfterRefund = await call("/api/loyalty", { headers: authHeaders });
  assert.equal(loyaltyAfterRefund.body.balance, earnedPoints);
  assert.ok(loyaltyAfterRefund.body.ledger.some(entry => entry.eventType === "refund"));

  const incidentForm = new FormData();
  incidentForm.append("incidentType", "damage");
  incidentForm.append("description", "Повреждение переднего бампера");
  incidentForm.append("amount", "3500");
  incidentForm.append("incidentDate", dateOffset(-1));
  incidentForm.append("fineReference", "");
  incidentForm.append("repairCost", "12500");
  incidentForm.append("repairDescription", "Замена и окраска переднего бампера");
  incidentForm.append("chargeCustomer", "true");
  incidentForm.append("photo", new Blob([Buffer.from([0xff,0xd8,0xff,0xe0,0x00,0x10]), "fake-jpeg-evidence"], { type: "image/jpeg" }), "damage.jpg");
  const incidentResponse = await fetch(base + `/api/admin/bookings/${booking.body.booking.id}/incidents`, {
    method: "POST", headers: ownerAccount.headers, body: incidentForm
  });
  assert.equal(incidentResponse.status, 201);
  const incident = await incidentResponse.json();
  assert.ok(incident.penaltyId);

  const incidentList = await call("/api/admin/incidents", { headers: adminHeaders });
  const savedIncident = incidentList.body.incidents.find(item => item.id === incident.incidentId);
  assert.equal(savedIncident.status, "charged");
  assert.equal(savedIncident.chargeCustomer, true);
  assert.equal(savedIncident.photoAvailable, true);
  assert.equal(savedIncident.incidentDate, dateOffset(-1));
  assert.equal(savedIncident.repairCost, 12500);
  assert.equal(savedIncident.repairDescription, "Замена и окраска переднего бампера");
  assert.equal(savedIncident.repairStatus, "not_assessed");
  const expensesBeforeRepair = await call("/api/admin/expenses?from="+dateOffset(-1)+"&to="+dateOffset(-1), { headers: adminHeaders });
  assert.ok(!expensesBeforeRepair.body.expenses.some(item => item.description.includes("инцидент #"+incident.incidentId)), "repair estimate must not be booked as an actual expense");
  const repairPlanned = await call(`/api/admin/incidents/${incident.incidentId}/repair-status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({
      status: "planned", blocksBooking: true, blockStartDate: dateOffset(60), blockEndDate: dateOffset(63)
    })
  });
  assert.equal(repairPlanned.response.status, 200);
  assert.equal(repairPlanned.body.repairStatus, "planned");
  assert.ok(repairPlanned.body.maintenanceId);
  const repairAvailability = await call(`/api/cars/${carId}/availability?from=${dateOffset(60)}&to=${dateOffset(64)}`);
  assert.ok(repairAvailability.body.busy.some(period => period.source === "maintenance" && period.startDate === dateOffset(60) && period.endDate === dateOffset(63)));
  const bookingDuringIncidentRepair = await call("/api/bookings", {
    method: "POST", headers: authHeaders, body: JSON.stringify({
      carId, startDate: dateOffset(61), endDate: dateOffset(62),
      customerName: "Тестовый клиент", customerPhone: "+79990000000"
    })
  });
  assert.equal(bookingDuringIncidentRepair.response.status, 409);
  const repairStarted = await call(`/api/admin/incidents/${incident.incidentId}/repair-status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "in_progress", blocksBooking: true, blockStartDate: dateOffset(1), blockEndDate: dateOffset(2) })
  });
  assert.equal(repairStarted.response.status, 200);
  const availabilityDuringOngoingRepair = await call("/api/cars/" + booking.body.booking.carId + "/availability?from=" + dateOffset(5) + "&to=" + dateOffset(8));
  assert.ok(availabilityDuringOngoingRepair.body.busy.some(item => item.source === "maintenance"), "in-progress repair must keep car unavailable after estimated end date");
  const repairWithoutDetails = await call(`/api/admin/incidents/${incident.incidentId}/repair-status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "completed", repairDescription: "" })
  });
  assert.equal(repairWithoutDetails.response.status, 400, "repair completion requires a work description");
  const repairCompleted = await call(`/api/admin/incidents/${incident.incidentId}/repair-status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "completed", repairDescription: "Замена и окраска переднего бампера", actualRepairCost: 13800 })
  });
  assert.equal(repairCompleted.response.status, 200);
  assert.ok(repairCompleted.body.repairCompletedAt);
  const repairAvailabilityAfterCompletion = await call(`/api/cars/${carId}/availability?from=${dateOffset(60)}&to=${dateOffset(64)}`);
  assert.ok(!repairAvailabilityAfterCompletion.body.busy.some(period => period.source === "maintenance" && period.startDate === dateOffset(60)), "completed repair no longer blocks availability");
  const repairedIncident = (await call("/api/admin/incidents", { headers: adminHeaders })).body.incidents.find(item => item.id === incident.incidentId);
  assert.equal(repairedIncident.repairStatus, "completed");
  assert.ok(repairedIncident.repairCompletedAt);
  const availabilityAfterRepair = await call("/api/cars/" + booking.body.booking.carId + "/availability?from=" + dateOffset(5) + "&to=" + dateOffset(8));
  assert.ok(!availabilityAfterRepair.body.busy.some(item => item.source === "maintenance"), "completed repair must release the car");
  assert.equal(repairedIncident.repairActualCost, 13800);
  const incidentExpenses = await call("/api/admin/expenses?from="+dateOffset(0)+"&to="+dateOffset(0), { headers: adminHeaders });
  assert.ok(incidentExpenses.body.expenses.some(item => item.amount === 13800 && item.description.includes("инциденту #"+incident.incidentId)));


  const invalidFineForm = new FormData();
  invalidFineForm.append("incidentType", "traffic_fine");
  invalidFineForm.append("description", "Проверка обязательного номера постановления");
  invalidFineForm.append("amount", "0");
  invalidFineForm.append("chargeCustomer", "false");
  const invalidFine = await fetch(base + `/api/admin/bookings/${booking.body.booking.id}/incidents`, { method: "POST", headers: ownerAccount.headers, body: invalidFineForm });
  assert.equal(invalidFine.status, 400, "traffic fine requires a resolution reference");

  const incidentPhoto = await fetch(base + `/api/admin/incidents/${incident.incidentId}/photo`, { headers: adminHeaders });
  assert.equal(incidentPhoto.status, 200);
  assert.ok((incidentPhoto.headers.get("content-type") || "").startsWith("image/"));

  const operatorIncidentForm = new FormData();
  operatorIncidentForm.append("incidentType", "other");
  operatorIncidentForm.append("description", "Проверка запрета клиенту");
  operatorIncidentForm.append("amount", "1000");
  operatorIncidentForm.append("chargeCustomer", "true");
  const operatorCharge = await fetch(base + `/api/admin/bookings/${booking.body.booking.id}/incidents`, {
    method: "POST", headers: authHeaders, body: operatorIncidentForm
  });
  assert.equal(operatorCharge.status, 403);

  const waivedIncident = await call(`/api/admin/incidents/${incident.incidentId}/status`, {
    method: "PATCH", headers: adminHeaders, body: JSON.stringify({ status: "waived" })
  });
  assert.equal(waivedIncident.response.status, 200);
  const incidentPenalties = await call("/api/admin/penalties", { headers: adminHeaders });
  assert.equal(incidentPenalties.body.penalties.find(item => item.id === incident.penaltyId).status, "waived");
  assert.equal((await call("/api/admin/incidents", { headers: authHeaders })).response.status, 403);

  const tenantBackup = await fetch(base + "/api/admin/backup", { headers: adminHeaders });
  assert.equal(tenantBackup.status, 501, "tenant admins must not receive a whole-platform backup");
  const unauthenticatedBackup = await fetch(base + "/api/internal/backup");
  assert.equal(unauthenticatedBackup.status, 401, "internal backup endpoint must require its job token");
  const backupResponse = await fetch(base + "/api/internal/backup", {
    headers: { Authorization: "Bearer " + backupJobToken }
  });
  assert.equal(backupResponse.status, 200);
  assert.ok((backupResponse.headers.get("content-type") || "").includes("application/octet-stream"));
  assert.equal(backupResponse.headers.get("cache-control"), "private, no-store", "sensitive backup archives must never be cached");
  assert.equal(backupResponse.headers.get("pragma"), "no-cache");
  assert.equal(backupResponse.headers.get("x-content-type-options"), "nosniff");
  const backupBytes = await backupResponse.arrayBuffer();
  assert.ok(backupBytes.byteLength > 500);
  const backupArchivePath = path.join(directory, "topavto-test-backup.tavbak");
  const backupPlainArchivePath = path.join(directory, "topavto-test-backup.tar.gz");
  await writeFile(backupArchivePath, Buffer.from(backupBytes));
  await decryptBackupFile(backupArchivePath, backupPlainArchivePath, backupEncryptionKey);
  const backupManifestResult = spawnSync("tar", ["-xOf", backupPlainArchivePath, "manifest.json"], { encoding: "utf8" });
  assert.equal(backupManifestResult.status, 0, backupManifestResult.stderr);
  const backupManifest = JSON.parse(backupManifestResult.stdout);
  assert.equal(backupManifest.format, "topavto-backup");
  assert.equal(backupManifest.version, 1);
  assert.ok(/^[a-f0-9]{64}$/.test(backupManifest.database.sha256));
  const restoreDryRun = spawnSync(process.execPath, [path.join(process.cwd(), "scripts/restore-backup.js"), backupArchivePath], {
    cwd: process.cwd(),
    env: { ...process.env, BACKUP_ENCRYPTION_KEY: backupEncryptionKey, DATABASE_FILE: path.join(directory, "test.sqlite"), PRIVATE_UPLOADS_DIR: path.join(directory, "uploads") },
    encoding: "utf8"
  });
  assert.equal(restoreDryRun.status, 0, restoreDryRun.stdout + restoreDryRun.stderr);
  assert.match(restoreDryRun.stdout, /Резервная копия проверена/);
  assert.match(restoreDryRun.stdout, /файлы приложения не изменены/);
  assert.equal((await call("/api/admin/backup", { headers: authHeaders })).response.status, 403);

  const auditLog = await call("/api/admin/audit?limit=200", { headers: adminHeaders });
  assert.equal(auditLog.response.status, 200);
  assert.ok(auditLog.body.total >= auditLog.body.events.length);
  const filteredAudit = await call("/api/admin/audit?actorRole=owner&action=staff.create", { headers: adminHeaders });
  assert.equal(filteredAudit.response.status, 200);
  assert.ok(filteredAudit.body.events.length > 0);
  assert.ok(filteredAudit.body.events.every(event => event.actorRole === "owner" && event.action === "staff.create"));
  assert.ok(filteredAudit.body.events.some(event => event.actorName === "Владелец тест"));
  const managerAudit = await call("/api/admin/audit?actorRole=manager", { headers: adminHeaders });
  assert.equal(managerAudit.response.status, 200);
  assert.ok(managerAudit.body.events.some(event => event.actorName === "Управляющий тест"));
  assert.equal((await call("/api/admin/audit?from=not-a-date", { headers: adminHeaders })).response.status, 400);
  const auditCsvResponse = await fetch(base + "/api/admin/audit/export?actorRole=owner", { headers: adminHeaders });
  assert.equal(auditCsvResponse.status, 200);
  assert.ok((auditCsvResponse.headers.get("content-type") || "").includes("text/csv"));
  const auditCsvBytes = Buffer.from(await auditCsvResponse.arrayBuffer());
  assert.deepEqual([...auditCsvBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const auditCsv = auditCsvBytes.toString("utf8");
  assert.ok(auditCsv.includes("staff.create"));
  assert.equal((await fetch(base + "/api/admin/audit/export", { headers: authHeaders })).status, 403);
  const auditActions = auditLog.body.events.map(event => event.action);
  assert.ok(auditActions.includes("staff.create"));
  assert.ok(auditActions.includes("promo.create"));
  assert.ok(auditActions.includes("extra.create"));
  assert.ok(auditActions.includes("car.update"));
  assert.ok(auditActions.includes("expense.create"));
  assert.ok(auditActions.includes("maintenance.create"));
  assert.ok(auditActions.includes("booking.create"));
  assert.ok(auditActions.includes("incident.create"));
  assert.ok(auditActions.includes("loyalty.settings.update"));
  assert.ok(auditActions.includes("documents.requirement.update"));
  assert.ok(auditActions.includes("document.review"));
  assert.ok(auditActions.includes("document.profile.upload"));
  assert.ok(auditActions.includes("document.booking.upload"));
  assert.ok(auditActions.includes("document.booking.attach"));
  assert.equal(auditActions.includes("backup.encrypted.create"), false, "platform-wide backup is not a tenant audit event");
  const platformAuditDb=new Database(path.join(directory,"test.sqlite"),{readonly:true});
  const platformBackupAudit=platformAuditDb.prepare("SELECT actor_type,action,entity_type FROM platform_audit_logs WHERE action='backup.encrypted.create' ORDER BY id DESC LIMIT 1").get();
  assert.ok(platformBackupAudit,"platform-wide backup must be recorded in the platform audit log");
  assert.deepEqual(platformBackupAudit,{actor_type:"service",action:"backup.encrypted.create",entity_type:"backup"});
  platformAuditDb.close();
  assert.equal(JSON.stringify(auditLog.body.events).includes(temporaryCredential), false);
  assert.equal(JSON.stringify(auditLog.body.events).includes("owner@example.test"), false);
  assert.equal((await call("/api/admin/audit", { headers: authHeaders })).response.status, 403);

  const malformedAuth = await call("/api/admin/audit", { headers: { Authorization: "Bearer not-a-valid-token" } });
  assert.equal(malformedAuth.response.status, 401);

  const invalidPromo = await call("/api/admin/promos", {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ code: "<script>alert(1)</script>", discountType: "percent", discountValue: 10, active: true })
  });
  assert.equal(invalidPromo.response.status, 400);

  const concurrentPromo = await call("/api/admin/promos", {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ code: "ONCEONLY", discountType: "fixed", discountValue: 500, maxUses: 1, active: true })
  });
  assert.equal(concurrentPromo.response.status, 201);
  const promoAttempts = await Promise.all([5, 6].map((index, offset) => call("/api/bookings", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      carId: cars.body.cars[index].id,
      startDate: dateOffset(80 + offset * 5),
      endDate: dateOffset(83 + offset * 5),
      customerName: "Тестовый клиент", customerPhone: "+79990000000", promoCode: "ONCEONLY"
    })
  })));
  assert.deepEqual(promoAttempts.map(x => x.response.status).sort(), [201, 400]);
  const oneUseStatus = await call("/api/admin/promos", { headers: adminHeaders });
  assert.equal(oneUseStatus.body.promos.find(x => x.code === "ONCEONLY").usedCount, 1);

  const samePeriod = { carId: cars.body.cars[7].id, startDate: dateOffset(90), endDate: dateOffset(93), customerName: "Тестовый клиент", customerPhone: "+79990000000" };
  const simultaneousBookings = await Promise.all([1, 2].map(() => call("/api/bookings", {
    method: "POST", headers: authHeaders, body: JSON.stringify(samePeriod)
  })));
  assert.deepEqual(simultaneousBookings.map(x => x.response.status).sort(), [201, 409]);

  const loadStarted = Date.now();
  const parallelCars = await Promise.all(Array.from({ length: 40 }, () => call("/api/cars")));
  assert.ok(parallelCars.every(x => x.response.status === 200));
  assert.ok(Date.now() - loadStarted < 15000);


  const wrongCurrentPassword = await call("/api/auth/change-password", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ currentPassword: "incorrect-password", newPassword: "new-customer-password-456" })
  });
  assert.equal(wrongCurrentPassword.response.status, 400);
  const tooShortPassword = await call("/api/auth/change-password", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ currentPassword: "customer-password-123", newPassword: "short-pass" })
  });
  assert.equal(tooShortPassword.response.status, 400);

  const changedPassword = await call("/api/auth/change-password", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ currentPassword: "customer-password-123", newPassword: "new-customer-password-456" })
  });
  assert.equal(changedPassword.response.status, 200);
  assert.equal((await call("/api/auth/me", { headers: authHeaders })).response.status, 401);
  const newSession = await call("/api/auth/me", {
    headers: { Authorization: `Bearer ${changedPassword.body.token}` }
  });
  assert.equal(newSession.response.status, 200);
  const newLogin = await call("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ phone: "+7 999 000-00-00", password: "new-customer-password-456", remember: false })
  });
  assert.equal(newLogin.response.status, 200);

  const adminPasswordChange = await call("/api/auth/change-password", {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ currentPassword: "test-admin-password-123", newPassword: "new-admin-password-456789" })
  });
  assert.equal(adminPasswordChange.response.status, 403);

  const customerLogout = await call("/api/auth/logout", { method: "POST", headers: { Authorization: `Bearer ${newLogin.body.token}` } });
  assert.equal(customerLogout.response.status, 200);
  assert.equal(customerLogout.body.sessionsRevoked, true);
  assert.equal((await call("/api/auth/me", { headers: { Authorization: `Bearer ${newLogin.body.token}` } })).response.status, 401);

  const customerAccessLogin = await call("/api/auth/login", {
    method: "POST", body: JSON.stringify({ phone: "+7 999 000-00-00", password: "new-customer-password-456" })
  });
  assert.equal(customerAccessLogin.response.status, 200);
  const customerAccessHeaders = { Authorization: `Bearer ${customerAccessLogin.body.token}` };
  assert.equal((await call("/api/admin/cars/" + longCarId + "/profile", { headers: customerAccessHeaders })).response.status, 403, "customers cannot inspect internal vehicle profiles");
  assert.equal((await call("/api/admin/vehicle-documents/alerts", { headers: customerAccessHeaders })).response.status, 403, "customers cannot read fleet document alerts");
  const vehicleProfile = await call("/api/admin/cars/" + longCarId + "/profile", { headers: adminHeaders });
  assert.equal(vehicleProfile.response.status, 200);
  assert.equal(vehicleProfile.body.car.id, longCarId);
  assert.ok(Array.isArray(vehicleProfile.body.timeline));
  assert.ok(vehicleProfile.body.timeline.some(item => item.kind === "booking"), "vehicle profile includes booking history");
  assert.ok(Number.isInteger(vehicleProfile.body.summary.inspections), "vehicle profile reports handovers and inspections");
  assert.ok(Number.isInteger(vehicleProfile.body.summary.repairs), "vehicle profile reports repair records");
  assert.ok(Number.isFinite(vehicleProfile.body.summary.repairActualCost), "vehicle profile reports actual repair cost");
  assert.ok(vehicleProfile.body.timeline.every(item => ["booking","inspection","maintenance","expense","incident"].includes(item.kind)), "vehicle timeline uses supported event categories");
  const invalidVehicleDocument = await call("/api/admin/cars/" + longCarId + "/documents", {
    method: "POST", headers: adminHeaders,
    body: JSON.stringify({documentType:"osago",issuedOn:dateOffset(10),expiresOn:dateOffset(5)})
  });
  assert.equal(invalidVehicleDocument.response.status, 400, "document expiry cannot precede issue date");
  const vehicleDocument = await call("/api/admin/cars/" + longCarId + "/documents", {
    method: "POST", headers: adminHeaders,
    body: JSON.stringify({documentType:"osago",documentNumber:"TEST-OSAGO-001",issuer:"Тестовая страховая",issuedOn:dateOffset(-10),expiresOn:dateOffset(15),notes:"Тестовый полис"})
  });
  assert.equal(vehicleDocument.response.status, 201);
  const vehicleDocuments = await call("/api/admin/cars/" + longCarId + "/documents", { headers: adminHeaders });
  assert.equal(vehicleDocuments.response.status, 200);
  assert.ok(vehicleDocuments.body.documents.some(item => item.id === vehicleDocument.body.id));
  const documentAlerts = await call("/api/admin/vehicle-documents/alerts?withinDays=60", { headers: adminHeaders });
  assert.equal(documentAlerts.response.status, 200);
  assert.ok(documentAlerts.body.alerts.some(item => item.id === vehicleDocument.body.id && item.alertType === "due_30"));
  const archivedVehicleDocument = await call("/api/admin/vehicle-documents/" + vehicleDocument.body.id + "/archive", { method: "PATCH", headers: adminHeaders, body: JSON.stringify({}) });
  assert.equal(archivedVehicleDocument.response.status, 200);
  const archivedDocProfile = await call("/api/admin/cars/" + longCarId + "/profile", { headers: adminHeaders });
  assert.equal(archivedDocProfile.response.status, 200);
  assert.equal(archivedDocProfile.body.documents.find(item => item.id === vehicleDocument.body.id).status, "archived");

  const newFleetCar = await call("/api/admin/cars", {
    method: "POST", headers: adminHeaders,
    body: JSON.stringify({name:"Архивный тестовый автомобиль",year:2022,class:"Комфорт",pricePerDay:3000,price7To13:null,price14Plus:null,transmission:"Автомат",fuel:"Бензин",seats:5,imageUrl:"https://example.test/car.jpg",active:true})
  });
  assert.equal(newFleetCar.response.status, 201);
  const archivedCar = await call("/api/admin/cars/" + newFleetCar.body.car.id, { method: "DELETE", headers: adminHeaders });
  assert.equal(archivedCar.response.status, 200);
  assert.equal(archivedCar.body.archived, true, "vehicle deletion is always a soft archive");
  const restoredCar = await call("/api/admin/cars/" + newFleetCar.body.car.id + "/restore", { method: "PATCH", headers: adminHeaders, body: JSON.stringify({}) });
  assert.equal(restoredCar.response.status, 200);

  const extensionStart=dateOffset(200),extensionEnd=dateOffset(203),extensionTarget=dateOffset(205);
  const extensionBooking=await call("/api/bookings",{method:"POST",headers:customerAccessHeaders,body:JSON.stringify({carId:newFleetCar.body.car.id,startDate:extensionStart,endDate:extensionEnd,customerName:"Тестовый клиент",customerPhone:"+79990000000"})});
  assert.equal(extensionBooking.response.status,201);
  const extensionDb=new Database(path.join(directory,"test.sqlite"));
  extensionDb.prepare("UPDATE bookings SET review_status='approved' WHERE id=?").run(extensionBooking.body.booking.id);
  extensionDb.close();
  const customerExtension=await call(`/api/bookings/${extensionBooking.body.booking.id}/extensions`,{method:"POST",headers:customerAccessHeaders,body:JSON.stringify({endDate:extensionTarget})});
  assert.equal(customerExtension.response.status,201,"customer can request an extension for an approved booking");
  assert.ok(customerExtension.body.additionalAmount>=0);
  const duplicateExtension=await call(`/api/bookings/${extensionBooking.body.booking.id}/extensions`,{method:"POST",headers:customerAccessHeaders,body:JSON.stringify({endDate:dateOffset(206)})});
  assert.equal(duplicateExtension.response.status,409,"only one pending extension request is allowed per booking");
  assert.equal((await call("/api/admin/extension-requests",{headers:customerAccessHeaders})).response.status,403,"customers cannot review extension requests");
  const pendingExtensions=await call("/api/admin/extension-requests",{headers:adminHeaders});
  assert.ok(pendingExtensions.body.requests.some(item=>item.id===customerExtension.body.id&&item.status==="requested"));
  const approvedExtension=await call(`/api/admin/extension-requests/${customerExtension.body.id}`,{method:"PATCH",headers:adminHeaders,body:JSON.stringify({status:"approved"})});
  assert.equal(approvedExtension.response.status,200,"staff approval must apply the new rental end date");
  assert.equal(approvedExtension.body.newEndDate,extensionTarget);
  const bookingsAfterExtension=await call("/api/bookings",{headers:customerAccessHeaders});
  const extendedBooking=bookingsAfterExtension.body.bookings.find(item=>item.id===extensionBooking.body.booking.id);
  assert.equal(extendedBooking.endDate,extensionTarget);
  assert.equal(extendedBooking.days,5);
  const extensionHistory=await call(`/api/admin/bookings/${extensionBooking.body.booking.id}/history`,{headers:adminHeaders});
  assert.equal(extensionHistory.response.status,200,`История бронирования не загрузилась: ${JSON.stringify(extensionHistory.body)}`);
  assert.ok(Array.isArray(extensionHistory.body.history),`В ответе истории нет массива history: ${JSON.stringify(extensionHistory.body)}`);
  assert.ok(extensionHistory.body.history.some(item=>item.reason.includes("Продление аренды одобрено")));

  const adminLogout = await call("/api/auth/logout", { method: "POST", headers: adminHeaders });
  assert.equal(adminLogout.response.status, 200);
  assert.equal((await call("/api/admin/session", { headers: adminHeaders })).response.status, 401);

});


test("TopAvto pages load JavaScript from external same-origin files", async () => {
  const pages = [
    ["index.html", "customer.js"],
    ["admin.html", "admin.js"],
    ["operations.html", "operations.js"]
  ];
  for (const [page, script] of pages) {
    const html = await readFile(new URL(`../public/${page}`, import.meta.url), "utf8");
    assert.equal(html.split("<script").length - 1, 2, `${page} should load the shared handler and one application script`);
    assert.ok(html.includes(`<script src="/js/${script}"></script>`), `${page} should load its same-origin script`);
    const jsPath = new URL(`../public/js/${script}`, import.meta.url);
    const js = await readFile(jsPath, "utf8");
    assert.ok(js.trim().length > 0, `${script} should not be empty`);
    if (page === "operations.html") {
      assert.ok(html.includes('id="inspectionSignatureCanvas"'), "operations must capture a drawn customer signature");
      assert.ok(html.includes('id="damageMap"'), "operations must include a vehicle damage map");
      assert.ok(js.includes("signatureData") && js.includes("damageMarks"), "operations must submit signature and damage marks");
      assert.ok(js.includes("inspection-act"), "operations must provide printable inspection acts");
    }
    if (page === "admin.html") {
      assert.ok(html.includes('id="customerDetail"'), "admin must include the customer CRM detail workspace");
      assert.ok(html.includes('id="customerSegment"'), "admin must expose customer segmentation");
      assert.ok(js.includes("/admin/customers/") && js.includes("showCustomerDetails"), "admin script must load customer profiles");
      assert.ok(js.includes("/offer"), "admin script must support sending personal offers");
    }
    const syntax = spawnSync(process.execPath, ["--check", jsPath.pathname], { encoding: "utf8" });
    assert.equal(syntax.status, 0, `${script} syntax error: ${syntax.stderr}`);
  }
});


test("TopAvto customer, admin and operations interfaces contain no inline style attributes", async () => {
  for (const file of ["index.html", "admin.html", "operations.html"]) {
    const html = await readFile(new URL(`../public/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(html, /\sstyle\s*=/i, `${file} must not contain inline style attributes`);
    assert.doesNotMatch(html, /<style\b/i, `${file} must not contain inline style blocks`);
  }
  for (const file of ["customer.js", "admin.js", "operations.js"]) {
    const script = await readFile(new URL(`../public/js/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(script, /\sstyle\s*=/i, `${file} must not generate inline style attributes`);
    assert.doesNotMatch(script, /\.style\.(?:cssText|display|height|width|opacity|margin|padding|color|background|border)/i, `${file} must use CSS classes instead of inline style mutation`);
  }
  const actionDispatcher = await readFile(new URL("../public/js/csp-actions.js", import.meta.url), "utf8");
  assert.doesNotMatch(actionDispatcher, /\.style\./i, "delegated image fallbacks must use CSS classes");
  assert.ok(actionDispatcher.includes("image-fallback-opacity"), "opacity fallback class must be applied");
  assert.ok(actionDispatcher.includes("image-fallback-hidden"), "visibility fallback class must be applied");
  const server = await readFile(new URL("../src/server.js", import.meta.url), "utf8");
  assert.ok(server.includes('<link rel="stylesheet" href="/css/contract.css">'), "contract must use an external stylesheet");
  assert.doesNotMatch(server, /<style\b/i, "server-generated contract must not contain inline styles");
  const contractCss = await readFile(new URL("../public/css/contract.css", import.meta.url), "utf8");
  assert.ok(contractCss.includes("@media print"), "contract stylesheet must preserve print layout");
});

test("TopAvto page styles load from external same-origin stylesheets", async () => {
  const pages = [
    ["index.html", "customer.css"],
    ["admin.html", "admin.css"],
    ["operations.html", "operations.css"]
  ];
  for (const [page, stylesheet] of pages) {
    const html = await readFile(new URL(`../public/${page}`, import.meta.url), "utf8");
    assert.doesNotMatch(html, /<style\b/i, `${page} must not contain an inline style block`);
    assert.ok(html.includes(`<link rel="stylesheet" href="/css/${stylesheet}">`), `${page} must load its same-origin stylesheet`);
    const css = await readFile(new URL(`../public/css/${stylesheet}`, import.meta.url), "utf8");
    assert.ok(css.trim().length > 0, `${stylesheet} must not be empty`);
  }
});

test("TopAvto pages use delegated actions without inline event handlers", async () => {
  const pages = [
    ["index.html", "customer.js"],
    ["admin.html", "admin.js"],
    ["operations.html", "operations.js"]
  ];
  for (const [page, script] of pages) {
    const html = await readFile(new URL(`../public/${page}`, import.meta.url), "utf8");
    const tags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.equal(tags.length, 2, `${page} should load the shared handler and page script`);
    assert.ok(html.indexOf('/js/csp-actions.js') < html.indexOf(`/js/${script}`), `${page} must load delegated actions first`);
    assert.ok(tags.every(tag => !tag[2].trim()), `${page} must not contain inline script code`);
    assert.doesNotMatch(html, /\son[a-z][a-z0-9_-]*\s*=/i, `${page} must not contain inline event attributes`);
  }

  const scripts = ["csp-actions.js", "customer.js", "admin.js", "operations.js", "print.js"];
  for (const script of scripts) {
    const jsPath = new URL(`../public/js/${script}`, import.meta.url);
    const js = await readFile(jsPath, "utf8");
    const syntax = spawnSync(process.execPath, ["--check", jsPath.pathname], { encoding: "utf8" });
    assert.equal(syntax.status, 0, `${script} syntax error: ${syntax.stderr}`);
    assert.doesNotMatch(js, /\son[a-z][a-z0-9_-]*\s*=/i, `${script} must not generate inline event attributes`);
  }

  const server = await readFile(new URL("../src/server.js", import.meta.url), "utf8");
  assert.doesNotMatch(server, /\son[a-z][a-z0-9_-]*\s*=/i, "generated contract HTML must not contain inline event attributes");
});
