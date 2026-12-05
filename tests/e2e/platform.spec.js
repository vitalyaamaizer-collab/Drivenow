import { test, expect } from "@playwright/test";
import { platformCredentials, assertNoHorizontalOverflow } from "./helpers.js";

test("platform operator opens the central SaaS console", async ({ page }) => {
  await page.goto("/platform.html", { waitUntil: "networkidle" });
  await page.locator("#phone").fill(platformCredentials.phone);
  await page.locator("#password").fill(platformCredentials.password);
  await page.locator("#loginButton").click();
  await page.locator("#app:not(.hidden)").waitFor();
  await expect(page.locator("#tenantRows .tenant-name").filter({ hasText: "TopAvto" })).toBeVisible();
  await expect(page.locator("#auditRows")).toContainText("platform.auth.login");
  const tenantSession = await page.evaluate(async () => (await fetch("/api/admin/session")).status);
  expect(tenantSession).toBe(401);
  await assertNoHorizontalOverflow(page);
});
