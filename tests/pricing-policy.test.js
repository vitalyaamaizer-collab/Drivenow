import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const files = await Promise.all([
  "src/server.js",
  "src/db.js",
  "public/js/customer.js",
  "public/admin.html",
  "public/js/admin.js",
  "docs/pricing-policy.md"
].map((path) => readFile(new URL("../" + path, import.meta.url), "utf8")));
const [server, db, customer, adminHtml, adminJs, policy] = files;

test("rental prices are selected from per-car day-rate tiers", () => {
  assert.match(server, /days>=14\?\(car\.price_14_plus\|\|car\.price_7_13\|\|car\.price_per_day\):days>=7\?\(car\.price_7_13\|\|car\.price_per_day\):car\.price_per_day/);
  assert.match(customer, /n>=14\?\(selectedCar\.price14Plus\|\|selectedCar\.price7To13\|\|baseRate\):n>=7\?\(selectedCar\.price7To13\|\|baseRate\):baseRate/);
});

test("global percentage tariff system is not exposed or loaded", () => {
  assert.doesNotMatch(server, /\/api\/admin\/tariffs|\/api\/pricing\/long-rental-rules/);
  assert.doesNotMatch(customer, /loadLongRentalRules|tariffRulesLoaded|\/pricing\/long-rental-rules/);
  assert.doesNotMatch(adminHtml, /data-tab="tariffs"|id="tariffsTab"/);
  assert.doesNotMatch(adminJs, /loadTariffs|tariffs:loadTariffs/);
  assert.doesNotMatch(db, /CREATE TABLE IF NOT EXISTS rental_discount_rules/);
  assert.match(policy, /1–6 дней/);
  assert.match(policy, /7–13 дней/);
  assert.match(policy, /14 дней и более/);
});
