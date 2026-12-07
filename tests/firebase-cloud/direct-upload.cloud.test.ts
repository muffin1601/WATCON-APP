import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { freshInstall, signIn } from "./fixtures";
import { hasEmulators } from "./helpers";

/**
 * REAL Cloud Storage, signed-URL ("direct") mode — the path the emulator cannot exercise:
 * start session → V4 signed PUT (browser path) → complete (size/type/hash verified) → V4 signed GET redirect → bytes identical,
 * plus the CORS preflight the browser sends from the Preview origin. Creates tracked test data only.
 */
const ORIGIN = process.env.APP_URL ?? "https://watcon-erp-preview.vercel.app";

describe.skipIf(!hasEmulators)("direct signed-URL upload + download (real Cloud Storage)", () => {
  it("round-trips a real PNG, enforces CORS for the Preview origin only, and rejects tampering", async () => {
    const docs = await import("@/modules/documents/attachments");
    const projects = await import("@/modules/projects/service");
    const sharp = (await import("sharp")).default;
    const install = await freshInstall();
    const sa = (await signIn("owner", install.admin.password)).user;
    const project = await projects.createProject(sa, { name: `Upload probe ${randomUUID().slice(0, 4)}`, siteAddress: "Probe", description: "cloud upload test", priority: "MEDIUM", status: "PLANNING", memberIds: [] });
    const png = new Uint8Array(await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 10, g: 120, b: 200 } } }).png().toBuffer());

    const t = await docs.startUpload(sa, { entityType: "project", entityId: project.id, category: "MATERIAL_PHOTO", fileName: "probe.png", sizeBytes: png.length, declaredType: "image/png" });
    expect(t.mode).toBe("direct");
    expect(new URL(t.url).hostname).toBe("storage.googleapis.com");

    // CORS preflight from the Preview origin (what the browser does before the PUT).
    const pre = await fetch(t.url, { method: "OPTIONS", headers: { Origin: ORIGIN, "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": Object.keys(t.headers).join(",") } });
    expect(pre.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    const bad = await fetch(t.url, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "PUT" } });
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();

    // Wrong content type must not satisfy the signature.
    const wrong = await fetch(t.url, { method: "PUT", headers: { ...t.headers, "Content-Type": "application/pdf" }, body: png });
    expect(wrong.status).toBeGreaterThanOrEqual(400);

    const put = await fetch(t.url, { method: "PUT", headers: t.headers, body: png });
    expect(put.status).toBe(200);
    // Write-once: a second PUT of the same signed URL cannot overwrite.
    const again = await fetch(t.url, { method: "PUT", headers: t.headers, body: png });
    expect(again.status).toBeGreaterThanOrEqual(400);

    const done = await docs.completeUpload(sa, t.sessionId);
    expect(done.version).toBe(1);

    const plan = await docs.downloadPlan(sa, done.id, true);
    expect(plan.kind === "redirect" || plan.kind === "stream").toBe(true);
    if (plan.kind === "redirect") {
      const got = new Uint8Array(await (await fetch(plan.url)).arrayBuffer());
      expect(Buffer.compare(Buffer.from(got), Buffer.from(png))).toBe(0);
    }
    const read = await docs.readAttachment(sa, done.id);
    expect(read.bytes.length).toBe(png.length);
    const thumb = await docs.readThumbnail(sa, done.id);
    expect(thumb.bytes.length).toBeGreaterThan(100);
  });
});
