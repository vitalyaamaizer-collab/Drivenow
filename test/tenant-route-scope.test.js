import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = fs.readFileSync(path.join(here, "../src/server.js"), "utf8");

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
  assert.match(crm, /notifications\(tenant_id,/);
});

test("background booking reminders carry each booking's tenant", () => {
  const worker = section("const dispatchBookingReminders=", "const notifyAdmin=");
  assert.match(worker, /b\.tenant_id tenantId/);
  assert.match(worker, /booking_reminders\(tenant_id,/);
  assert.match(worker, /notify\([\s\S]*row\.tenantId\)/);
});
