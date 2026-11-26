import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const sw = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");
const offline = await readFile(new URL("../public/offline.html", import.meta.url), "utf8");

test("PWA precaches customer, staff and offline entry pages", () => {
  for (const path of ["./index.html", "./admin.html", "./operations.html", "./offline.html"]) {
    assert.ok(sw.includes(path), "missing shell page " + path);
  }
  assert.match(sw, /topavto-pwa-shell-v2/);
});

test("PWA never caches API requests or non-GET requests", () => {
  assert.match(sw, /request\.method!=="GET"/);
  assert.match(sw, /url\.pathname\.startsWith\("\/api\/"\)/);
});

test("PWA caches only safe same-origin responses without private/no-store directives", () => {
  assert.match(sw, /url\.origin!==self\.location\.origin/);
  assert.match(sw, /no-store\|private/i);
  assert.match(sw, /response\.type==="opaque"/);
});

test("navigation is network-first and has a dedicated offline fallback", () => {
  assert.match(sw, /request\.mode==="navigate"/);
  assert.match(sw, /fetch\(request\)/);
  assert.match(sw, /caches\.match\("\.\/offline\.html"\)/);
});

test("static assets are cache-first and never receive an HTML fallback", () => {
  assert.match(sw, /caches\.match\(request\)/);
  assert.match(sw, /\["script","style","image","font"\]/);
  assert.match(sw, /Ресурс недоступен без подключения к интернету/);
});

test("offline page is Russian, mobile-friendly and has no inline scripts or handlers", () => {
  assert.match(offline, /<html lang="ru">/);
  assert.match(offline, /name="viewport"/);
  assert.match(offline, /Нет подключения к интернету/);
  assert.doesNotMatch(offline, /<script|on(?:click|load|error)=/i);
});
