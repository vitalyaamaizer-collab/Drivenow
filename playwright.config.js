import { defineConfig, devices } from "playwright/test";
const port = Number(process.env.TOPAVTO_E2E_PORT || 4179);
const baseURL = `http://127.0.0.1:${port}`;
export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]] : "list",
  timeout: 30_000,
  expect: { timeout: 8_000 },
  use: {
    baseURL,
    extraHTTPHeaders: { "x-forwarded-host": "topavto.test" },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    ...devices["Desktop Chrome"]
  },
  projects: [
    { name: "customer", testMatch: "customer.spec.js" },
    { name: "business", testMatch: "business.spec.js" },
    { name: "admin", testMatch: "admin.spec.js" },
    { name: "platform", testMatch: "platform.spec.js" },
    { name: "business-logic", testMatch: "business-logic.spec.js" }
  ],
  webServer: { command: "node scripts/e2e-server.js", url: `${baseURL}/api/health`, reuseExistingServer: false, timeout: 60_000, env: { TOPAVTO_E2E_PORT: String(port) } }
});
