import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("customer booking history offers repeat action only for completed or cancelled bookings", async () => {
  const source = await readFile(new URL("../public/js/customer.js", import.meta.url), "utf8");
  assert.match(source, /\["completed","cancelled"\]\.includes\(b\.status\)/);
  assert.match(source, /data-repeat-booking="\$\{b\.carId\}"/);
});

test("repeat action reuses the active fleet car and opens the standard booking form", async () => {
  const source = await readFile(new URL("../public/js/customer.js", import.meta.url), "utf8");
  assert.match(source, /data-repeat-booking\]\'\)\.forEach/);
  assert.match(source, /cars\.some\(car=>car\.id===carId\)/);
  assert.match(source, /openBooking\(carId\)/);
});

test("repeat booking submits through the normal new-booking endpoint", async () => {
  const source = await readFile(new URL("../public/js/customer.js", import.meta.url), "utf8");
  assert.match(source, /api\("\/bookings",\{method:"POST",body:JSON\.stringify\(body\)\}\)/);
  assert.match(source, /Ожидает проверки|Администратор проверит паспорт/);
});
