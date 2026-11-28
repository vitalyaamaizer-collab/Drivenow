import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [html, client, server, maintenanceDocs] = await Promise.all([
  readFile(new URL("../public/operations.html", import.meta.url), "utf8"),
  readFile(new URL("../public/js/operations.js", import.meta.url), "utf8"),
  readFile(new URL("../src/server.js", import.meta.url), "utf8"),
  readFile(new URL("../docs/maintenance-alerts.md", import.meta.url), "utf8")
]);

test("all operations sections are available to owner and manager only", () => {
  const roleAttributes = [...html.matchAll(/data-roles="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(roleAttributes.length > 0);
  assert.ok(roleAttributes.every((roles) => roles === "admin,manager"));
  assert.doesNotMatch(html, /mechanic|accountant|operator/i);
  assert.doesNotMatch(client, /'accountant'|'operator'/i);
});

test("maintenance reminders are created for both owner and manager", () => {
  assert.match(server, /tenant_memberships WHERE tenant_id=\? AND tenant_role IN \('owner','manager'\) AND status='active'/);
  assert.match(maintenanceDocs, /«Владелец» и «Управляющий»/);
  assert.doesNotMatch(maintenanceDocs, /механик/i);
});
