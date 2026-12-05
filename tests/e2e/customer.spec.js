import { test, expect } from "@playwright/test";
import { assertNoHorizontalOverflow } from "./helpers.js";

test("customer app loads the fleet and remains usable on mobile widths", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await expect(page.locator("#cars .car").first()).toBeVisible();
  expect(await page.locator("#cars .car").count()).toBeGreaterThanOrEqual(6);
  await assertNoHorizontalOverflow(page, [320, 360, 390, 430, 768, 1024]);
  expect(errors, "customer page JavaScript errors").toEqual([]);
});

test("customer registration uses phone and password without requiring email", async ({ page }) => {
  await page.goto("/");
  await page.locator("#accountBtn").click();
  await page.locator('[data-auth="register"]').click();
  await page.locator("#authName").fill("Playwright Customer");
  await page.locator("#authPhone").fill("+79991112233");
  await page.locator("#authPassword").fill("playwright-customer-password-123");
  await page.locator("#authSubmit").click();
  await expect(page.locator("#accountBtn")).toContainText("Playwright");
  await page.reload();
  await expect(page.locator("#accountBtn")).toContainText("Playwright");
  await page.locator('[data-page="profilePage"]').click();
  await expect(page.locator("#profileName")).toHaveValue("Playwright Customer");
});
