import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverSource = fs.readFileSync(path.resolve(here, "../src/server.js"), "utf8");
const routeLines = serverSource.split(/\r?\n/);

function routesFor(prefix) {
  return routeLines
    .map((source, index) => ({ source, line: index + 1 }))
    .filter(({ source }) => /app\.(?:get|post|put|patch|delete)\(\s*["']/.test(source) && source.includes(prefix));
}

function middlewareFor(route) {
  const parsed = route.source.match(/app\.(?:get|post|put|patch|delete)\(\s*["']([^"']+)["']\s*,(.*)/);
  assert.ok(parsed, "could not parse route at server.js:" + route.line);
  return { path: parsed[1], middleware: parsed[2].split(/\(req\s*,\s*res(?:\s*,|\s*\))/)[0] };
}

test("every platform API route is protected by the isolated platform session", () => {
  const routes = routesFor("/api/platform/");
  assert.ok(routes.length >= 5, "expected to discover the platform API route surface");

  for (const route of routes) {
    const { path: routePath, middleware } = middlewareFor(route);
    if (routePath === "/api/platform/auth/login") continue;
    assert.match(middleware, /\bplatformAuth\b/, "platform route at server.js:" + route.line + " must use platformAuth");
  }
});

test("every admin API route requires authentication and an explicit staff permission gate", () => {
  const routes = routesFor("/api/admin/");
  assert.ok(routes.length >= 30, "expected to discover the admin API route surface");

  const permissionGate = /\badmin\b|\boperationsAccess\b|\bfinanceAccess\b|\bfleetAccess\b|\bfleetReadAccess\b|\brequireStaff\s*\(/;
  for (const route of routes) {
    const { middleware } = middlewareFor(route);
    assert.match(middleware, /\bauth\b/, "admin route at server.js:" + route.line + " must use auth");
    assert.match(middleware, permissionGate, "admin route at server.js:" + route.line + " must use a staff permission gate");
  }
});

test("platform API routes do not fall back to tenant authentication", () => {
  const routes = routesFor("/api/platform/");
  for (const route of routes) {
    const { middleware } = middlewareFor(route);
    assert.doesNotMatch(middleware, /\bauth\b/, "platform route at server.js:" + route.line + " must not use tenant auth");
  }
});
