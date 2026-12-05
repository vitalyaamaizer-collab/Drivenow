export const adminCredentials = { phone: "+79990000008", password: "browser-admin-password-123" };
export const platformCredentials = { phone: "+79990000009", password: "platform-operator-password-123" };

export async function loginTenantAdmin(page, path = "/admin.html") {
  await page.goto(path, { waitUntil: "networkidle" });
  const phoneSelector = path.includes("/business") ? "#login" : "#phone";
  await page.locator(phoneSelector).fill(adminCredentials.phone);
  await page.locator("#password").fill(adminCredentials.password);
  await page.locator("#loginForm button").first().click();
  await page.locator("#app:not(.hidden)").waitFor();
}

export async function assertNoHorizontalOverflow(page, widths = [320, 360, 390, 430, 768, 1024, 1365]) {
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    const dimensions = await page.evaluate(() => ({ viewport: innerWidth, document: document.documentElement.scrollWidth }));
    if (dimensions.document > dimensions.viewport + 1) throw new Error(`Horizontal overflow at ${width}px: ${JSON.stringify(dimensions)}`);
  }
}
