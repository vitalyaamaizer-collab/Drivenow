import { test, expect } from "playwright/test";
import { loginTenantAdmin, assertNoHorizontalOverflow } from "./helpers.js";

test("business workspace authenticates a rental-company owner and shows tenant scope", async ({ page }) => {
  await loginTenantAdmin(page, "/business.html");
  await expect(page.locator("#welcomeTitle")).toContainText("Добро пожаловать");
  await expect(page.locator("#tenantName")).toHaveText("TopAvto");
  await expect(page.locator("#accountRole")).toContainText("Владелец автопроката");
  await expect(page.locator(".module")).toHaveCount(6);
  await assertNoHorizontalOverflow(page);
});

test("business workspace links into rental administration", async ({ page }) => {
  await loginTenantAdmin(page, "/business.html");
  await expect(page.locator('a[href="/admin.html?tab=bookings"]').first()).toBeVisible();
  await expect(page.locator('a[href="/admin.html"]')).toBeVisible();
});
