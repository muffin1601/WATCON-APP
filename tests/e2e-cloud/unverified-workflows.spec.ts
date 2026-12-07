import { expect, test } from "@playwright/test";

/**
 * Covers the screens the manual browser audit never opened: quotations, rate enquiries (UI),
 * stock reservations / planning, credit notes, financial reports, client-PO, supplier-quote token page,
 * plus the Material Planning 404 regression. Read-only: it only navigates and asserts "no error page".
 * Workflow *actions* on these screens (accept quotation, amend SO as a second user…) stay manual — see TESTING.md.
 */
const user = process.env.E2E_USER, pass = process.env.E2E_PASS;
test.skip(!user || !pass, "set E2E_USER and E2E_PASS");

const SCREENS = ["/quotations", "/rate-enquiries", "/material-planning", "/stock", "/client-pos", "/notes", "/payments", "/supplier-bills", "/running-bills", "/invoice-records", "/reports", "/accounts", "/approvals", "/documents", "/site-receipts", "/challans", "/purchase-orders", "/sales-orders"];

test.beforeEach(async ({ page }) => {
  // Protected Preview: one request with the automation-bypass token sets a cookie for the rest of the context.
  if (process.env.VERCEL_BYPASS_SECRET) await page.goto(`/login?x-vercel-protection-bypass=${encodeURIComponent(process.env.VERCEL_BYPASS_SECRET)}&x-vercel-set-bypass-cookie=samesitenone`);
  await page.goto("/login");
  await page.getByLabel("Email or username").fill(user!);
  await page.getByLabel("Password", { exact: true }).fill(pass!);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
});

for (const path of SCREENS) {
  test(`opens ${path} without an error page`, async ({ page }) => {
    const res = await page.goto(path);
    expect(res?.status(), path).toBeLessThan(400);
    await expect(page.getByText(/something went wrong|application error/i)).toHaveCount(0);
  });
}

test("material planning for an inaccessible project is a clean 404, not the error page", async ({ page }) => {
  await page.goto("/material-planning?projectId=does-not-exist");
  // The dashboard streams (loading.tsx), so the HTTP status is already 200 when notFound() fires; the rendered page is the proof.
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await expect(page.getByText(/something went wrong|application error/i)).toHaveCount(0);
});

test("unknown supplier-quote token shows a safe page", async ({ page }) => {
  const res = await page.goto("/quote/not-a-real-token");
  expect(res?.status()).toBeLessThan(500);
});
