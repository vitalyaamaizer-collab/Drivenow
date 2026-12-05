import { test, expect } from "@playwright/test";
import { loginTenantAdmin, assertNoHorizontalOverflow } from "./helpers.js";

test("rental admin loads tenant metrics and role-specific navigation", async ({ page }) => {
  await loginTenantAdmin(page);
  await expect(page.locator("#metrics .metric").first()).toBeVisible();
  await expect(page.locator("#adminEmail")).toContainText("+79990000008");
  await expect(page.locator(".nav-group")).toHaveCount(7);
  await expect(page.locator('[data-action="downloadBackup"]')).toHaveCount(0);
  await assertNoHorizontalOverflow(page);
});

test("rental admin sections remain usable across viewport widths", async ({ page }) => {
  await loginTenantAdmin(page);
  for (const tab of ["overview", "rentals", "cars", "crm", "reports", "staff", "audit"]) {
    const button = page.locator(`[data-tab="${tab}"]`).first();
    if (await button.count()) {
      await button.click();
      await page.waitForTimeout(80);
      const dimensions = await page.evaluate(() => ({
        viewport: innerWidth,
        document: document.documentElement.scrollWidth
      }));
      expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport + 1);
    }
  }
});
