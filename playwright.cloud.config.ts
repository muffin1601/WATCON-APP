import { defineConfig, devices } from "@playwright/test";

/**
 * Repeatable read-only route sweep against a RUNNING deployment (protected Preview, or a local server).
 *   BASE_URL=https://<preview>.vercel.app E2E_USER=<username> E2E_PASS=<password> npm run test:cloud
 * For a protected Preview also set VERCEL_BYPASS_SECRET (automation bypass; applied once as a cookie by the spec).
 * Creates no records. Credentials come from the environment only.
 */
export default defineConfig({
  testDir: "tests/e2e-cloud",
  workers: 1,
  timeout: 60_000,
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report-cloud" }]],
  use: {
    baseURL: process.env.BASE_URL ?? "http://localhost:3000",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
