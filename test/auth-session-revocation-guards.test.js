import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.resolve(here, "../src/server.js"), "utf8");

function section(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, "expected source marker: " + startMarker);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, "expected end marker: " + endMarker);
  return source.slice(start, end);
}

function route(routePath) {
  const marker = '"' + routePath + '"';
  const position = source.indexOf(marker);
  assert.notEqual(position, -1, "expected route " + routePath);
  const start = source.lastIndexOf("app.", position);
  const next = source.indexOf("\napp.", position);
  return source.slice(start, next === -1 ? source.length : next);
}

test("tenant sessions are checked against the current account token version and active state", () => {
  const auth = section("function auth(req,res,next)", "const hasFullStaffAccess");
  assert.match(auth, /jwt\.verify\(token,process\.env\.JWT_SECRET,\{issuer:"drivenow-api"\}\)/);
  assert.match(auth, /token_version tokenVersion/);
  assert.match(auth, /if\(!u\.isActive\)/);
  assert.match(auth, /\(p\.tokenVersion\?\?0\)!==u\.tokenVersion/);
});

test("platform sessions require platform scope, current token version, active account, and active platform membership", () => {
  const auth = section("function platformAuth(req,res,next)", "app.post(\"/api/platform/auth/login\"");
  assert.match(auth, /p\.scope!==\\"platform\\"|p\.scope!==\"platform\"/);
  assert.match(auth, /token_version tokenVersion/);
  assert.match(auth, /\(p\.tokenVersion\?\?0\)!==user\.tokenVersion/);
  assert.match(auth, /platform_admins WHERE user_id=\? AND status='active'/);
  assert.match(auth, /!user\.isActive/);
});

test("customer and staff logout revoke all account sessions and clear their cookies", () => {
  const logout = route("/api/auth/logout");
  assert.match(logout, /UPDATE users SET token_version=token_version\+1 WHERE id=\?/);
  assert.match(logout, /drivenow_customer_session/);
  assert.match(logout, /drivenow_staff_session/);
  assert.match(logout, /drivenow_admin_session/);
  assert.match(logout, /sessionsRevoked:true/);
});

test("customer and staff password changes verify the current password and revoke old sessions", () => {
  const change = route("/api/auth/change-password");
  assert.match(change, /newPassword:z\.string\(\)\.min\(12\)/);
  assert.match(change, /bcrypt\.compareSync\(p\.data\.currentPassword,row\.password_hash\)/);
  assert.match(change, /token_version=\?,must_change_password=0/);
  assert.match(change, /tokenVersion:nextVersion/);
  assert.match(change, /auth\.password\.change/);
});

test("platform logout revokes the shared account token version and clears the platform cookie", () => {
  const logout = route("/api/platform/auth/logout");
  assert.match(logout, /platformAuth/);
  assert.match(logout, /UPDATE users SET token_version=token_version\+1 WHERE id=\?/);
  assert.match(logout, /drivenow_platform_session/);
});

test("platform password changes verify the current password, strengthen the password, and rotate the session", () => {
  const change = route("/api/platform/auth/change-password");
  assert.match(change, /platformAuth/);
  assert.match(change, /newPassword:z\.string\(\)\.min\(12\)/);
  assert.match(change, /bcrypt\.compareSync\(p\.data\.currentPassword,row\.password_hash\)/);
  assert.match(change, /token_version=\?,must_change_password=0/);
  assert.match(change, /tokenVersion:nextVersion/);
  assert.match(change, /drivenow_platform_session/);
});

test("session cookies are HTTP-only, secure outside development, and same-site strict", () => {
  const cookies = section("function setSessionCookie", "function tenantSelectorForRequest");
  assert.match(cookies, /httpOnly:true/);
  assert.match(cookies, /secure:process\.env\.NODE_ENV!==\"development\"/);
  assert.match(cookies, /sameSite:\"strict\"/);
});
