import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.resolve(here, "../src/server.js"), "utf8");

function routeSource(routePath) {
  const escaped = routePath.replaceAll("/", "\\/");
  const pattern = "app\\.(?:get|post|put|patch|delete)\\(\\s*['\"]" + escaped + "['\"]([\\s\\S]*?)(?=\\napp\\.|\\n\\s*\\}\\);|$)";
  const match = source.match(new RegExp(pattern));
  assert.ok(match, "expected route " + routePath + " to exist");
  return match[0];
}

test("customer booking documents are scoped to the authenticated customer and tenant", () => {
  const route = routeSource("/api/bookings/:id/documents");
  assert.match(route, /auth/);
  assert.match(route, /tenant_id=\?/);
  assert.match(route, /user_id=\?/);
});

test("profile documents are restricted to the authenticated customer and hide stored filenames", () => {
  const list = routeSource("/api/profile/documents");
  assert.match(list, /auth/);
  assert.match(list, /profile_documents\\s+WHERE\\s+tenant_id=\\?\\s+AND\\s+user_id=\\?/);
  assert.match(list, /storedName/);
  assert.match(list, /\\(\\{storedName,\\.\\.\\.doc\\}\\)/);

  const remove = routeSource("/api/profile/documents/:type");
  assert.match(remove, /auth/);
  assert.match(remove, /profile_documents\\s+WHERE\\s+tenant_id=\\?\\s+AND\\s+user_id=\\?/);
});

test("admin document file access is tenant-scoped and non-cacheable", () => {
  const route = routeSource("/api/admin/documents/:id/file");
  assert.match(route, /auth\s*,\s*admin/);
  assert.match(route, /documents\s+WHERE\s+id=\?\s+AND\s+tenant_id=\?/);
  assert.match(route, /Cache-Control["']\s*,\s*["']private,\s*no-store/);
  assert.match(route, /X-Content-Type-Options/);
  assert.match(route, /privateFilePath\(/);
});

test("vehicle inspection photo access validates both event and photo tenant ownership", () => {
  const route = routeSource("/api/admin/vehicle-events/:eventId/photos/:photoId");
  assert.match(route, /auth\s*,\s*operationsAccess/);
  assert.match(route, /vehicle_events\s+WHERE\s+id=\?\s+AND\s+tenant_id=\?/);
  assert.match(route, /vehicle_event_photos\s+WHERE\s+id=\?\s+AND\s+tenant_id=\?\s+AND\s+vehicle_event_id=\?/);
  assert.match(route, /privateFilePath\(/);
  assert.match(route, /Cache-Control["']\s*,\s*["']private,\s*no-store/);
});

test("incident and legacy inspection photo endpoints scope database lookups by tenant", () => {
  const incident = routeSource("/api/admin/incidents/:id/photo");
  assert.match(incident, /auth\s*,\s*operationsAccess/);
  assert.match(incident, /vehicle_incidents\s+WHERE\s+id=\?\s+AND\s+tenant_id=\?/);
  assert.match(incident, /privateFilePath\(/);

  const legacy = routeSource("/api/admin/inspections/:id/photo");
  assert.match(legacy, /auth\s*,\s*operationsAccess/);
  assert.match(legacy, /vehicle_events\s+WHERE\s+id=\?\s+AND\s+tenant_id=\?/);
  assert.match(legacy, /privateFilePath\(/);
});

test("private uploads are not mounted as a public static directory", () => {
  assert.doesNotMatch(source, /express\.static\(\s*privateDir\s*\)/);
  assert.match(source, /createPrivateFileResolver\(privateDir\)/);
});
