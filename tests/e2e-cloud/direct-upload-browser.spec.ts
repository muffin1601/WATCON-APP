import { expect, test } from "@playwright/test";

/**
 * From the REAL Preview origin in a real browser: start session → signed PUT straight to Cloud Storage (CORS) →
 * complete → authenticated download → thumbnail. Proves keyless (Workload Identity) signing on Vercel + bucket CORS.
 * Creates one small tracked attachment on the first project it finds.
 */
const user = process.env.E2E_USER, pass = process.env.E2E_PASS;
test.skip(!user || !pass, "set E2E_USER and E2E_PASS");

test("browser → signed PUT → complete → download → thumbnail", async ({ page }) => {
  if (process.env.VERCEL_BYPASS_SECRET) await page.goto(`/login?x-vercel-protection-bypass=${encodeURIComponent(process.env.VERCEL_BYPASS_SECRET)}&x-vercel-set-bypass-cookie=samesitenone`);
  await page.goto("/login");
  await page.getByLabel("Email or username").fill(user!);
  await page.getByLabel("Password", { exact: true }).fill(pass!);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await page.goto("/projects");
  const hrefs = await page.locator('a[href^="/projects/"]').evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? ""));
  const projectId = hrefs.map((h) => h.split("/")[2] ?? "").find((id) => /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(id));
  expect(projectId, "a project to attach to (run a cloud workflow first)").toBeTruthy();

  const out = await page.evaluate(async (projectId) => {
    const canvas = document.createElement("canvas"); canvas.width = 320; canvas.height = 240;
    const ctx = canvas.getContext("2d")!; ctx.fillStyle = "#c33"; ctx.fillRect(0, 0, 320, 240);
    const blob: Blob = await new Promise((r) => canvas.toBlob((b) => r(b!), "image/png"));
    const start = await fetch("/api/attachments/uploads", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ entityType: "project", entityId: projectId, category: "MATERIAL_PHOTO", fileName: "browser-probe.png", sizeBytes: blob.size, declaredType: "image/png" }) });
    const sj = await start.json(); if (!sj.ok) return { startStatus: start.status, error: sj.error } as never; const t = sj.data;
    const put = await fetch(t.url, { method: t.method, headers: t.headers, body: blob });
    const done = await fetch(`/api/attachments/uploads/${t.sessionId}/complete`, { method: "POST" });
    const att = await done.json();
    const id = att.data.id;
    const dl = await fetch(`/api/attachments/${id}`);
    const bytes = new Uint8Array(await dl.arrayBuffer());
    const th = await fetch(`/api/attachments/${id}/thumb`);
    return { mode: t.mode, host: new URL(t.url).hostname, startStatus: start.status, put: put.status, complete: done.status, dl: dl.status, same: bytes.length === blob.size, type: dl.headers.get("content-type"), thumb: th.status };
  }, projectId!);

  expect(out).toMatchObject({ mode: "direct", host: "storage.googleapis.com", startStatus: 200, put: 200, complete: 200, same: true, thumb: 200 });
  expect(out.dl).toBeLessThan(400);
});
