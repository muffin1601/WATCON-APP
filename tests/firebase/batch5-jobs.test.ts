import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators, pngBytes } from "./helpers";
import { freshInstall, signIn } from "./fixtures";

/**
 * Batch 5 — background work on the emulators: idempotent job runs (duplicate / concurrent / retried),
 * task reminders, nightly reconciliation, the Cloud Functions maintenance sweeps (the SAME functions the deployed
 * schedulers call) and the job endpoint's secret check.
 */
describe.skipIf(!hasEmulators)("Background jobs & maintenance (emulator)", async () => {
  const { adminBucket, adminDb } = await import("@/lib/firebase/admin");
  const { COL, attachmentObjectPath } = await import("@/lib/firebase/paths");
  const { runJobOnce, todayIst } = await import("@/lib/firebase/job-runs");
  const { sendTaskReminders } = await import("@/modules/jobs/reminders.fs");
  const { runReconciliation } = await import("@/modules/jobs/reconcile.fs");
  const maintenance = await import("../../functions/src/maintenance");
  const functionJobs = await import("../../functions/src/jobs");
  const { Timestamp } = await import("firebase-admin/firestore");

  let orgId: string;
  let ownerId: string;

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    ownerId = (await signIn("owner", install.admin.password)).user.id;
    await adminBucket().deleteFiles({ force: true });
  });

  const task = (id: string, extra: Record<string, unknown>) => adminDb().doc(`orgs/${orgId}/tasks/${id}`).create({ code: `T-${id}`, title: `Task ${id}`, status: "TODO", dueDate: "2026-12-01", assigneeIds: [ownerId], ownerId, ...extra });

  it("runJobOnce: DONE is never repeated, 6 concurrent callers run it once, a failure is retried", async () => {
    let runs = 0;
    const work = async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 40));
      return { n: runs };
    };
    const outcomes = await Promise.all(Array.from({ length: 6 }, () => runJobOnce(orgId, "demo", "2026-12-05", work)));
    expect(runs).toBe(1);
    expect(outcomes.filter((o) => o.status === "done")).toHaveLength(1);
    expect(outcomes.filter((o) => o.status !== "done").every((o) => o.status === "in-progress" || o.status === "already-done")).toBe(true);
    expect(await runJobOnce(orgId, "demo", "2026-12-05", work)).toEqual({ status: "already-done" });
    expect(runs).toBe(1);

    // A failed run records the error and the retry (same period) runs again; then it is DONE for good.
    let fail = true;
    const flaky = async () => {
      if (fail) throw new Error("boom");
      return { ok: 1 };
    };
    await expect(runJobOnce(orgId, "flaky", "2026-12-05", flaky)).rejects.toThrow("boom");
    const failed = (await adminDb().doc(`orgs/${orgId}/${COL.jobRuns}/flaky__2026-12-05`).get()).data()!;
    expect(failed).toMatchObject({ status: "FAILED", attempt: 1, error: "boom" });
    fail = false;
    expect((await runJobOnce(orgId, "flaky", "2026-12-05", flaky)).status).toBe("done");
    expect((await adminDb().doc(`orgs/${orgId}/${COL.jobRuns}/flaky__2026-12-05`).get()).get("attempt")).toBe(2);
    // A new day is a new run.
    expect((await runJobOnce(orgId, "demo", "2026-12-06", work)).status).toBe("done");
    expect(todayIst(Date.parse("2026-12-05T20:00:00Z"))).toBe("2026-12-06"); // 01:30 IST next morning
  });

  it("reminders: open tasks due today or overdue notify assignees + owner once per day, even when the job runs twice", async () => {
    await task("overdue", { dueDate: "2026-12-01" });
    await task("today", { dueDate: "2026-12-05" });
    await task("future", { dueDate: "2026-12-30" });
    await task("done", { dueDate: "2026-12-01", status: "COMPLETED" });
    await task("nodate", { dueDate: null });
    const first = await sendTaskReminders(orgId, "2026-12-05");
    expect(first).toMatchObject({ tasks: 2, created: 2 }); // assignee == owner → one notification each
    const again = await sendTaskReminders(orgId, "2026-12-05");
    expect(again).toMatchObject({ tasks: 2, created: 0, skipped: 2 });
    const notes = (await adminDb().collection(`orgs/${orgId}/notifications`).get()).docs.map((d) => d.data());
    expect(notes.filter((n) => n.type === "TASK_OVERDUE")).toHaveLength(1);
    expect(notes.filter((n) => n.type === "TASK_DUE_TODAY")).toHaveLength(1);
    // The next day reminds again.
    expect((await sendTaskReminders(orgId, "2026-12-06")).created).toBe(2);
  });

  it("reconciliation: stores a compact result, stays quiet when consistent, tells Super Admins (once) when not", async () => {
    const quiet = await runReconciliation(orgId, "2026-12-05");
    expect(quiet).toEqual({ stockErrors: 0, stockWarnings: 0, accountErrors: 0 });
    const summary = (await adminDb().doc(`orgs/${orgId}/summaries/reconciliation`).get()).data()!;
    expect(summary.stock.errors).toBe(0);
    expect((await adminDb().collection(`orgs/${orgId}/notifications`).where("type", "==", "RECONCILIATION").get()).size).toBe(0);

    // A stock balance that no ledger entry explains is reported — and never "fixed".
    const ib = randomUUID();
    const loc = randomUUID();
    await adminDb().doc(`orgs/${orgId}/stockBalances/${ib}__${loc}`).create({ itemBrandId: ib, locationId: loc, onHand: 5000, reserved: 0, reservedBy: {} });
    const bad = await runReconciliation(orgId, "2026-12-06");
    expect(bad.stockErrors).toBeGreaterThan(0);
    await runReconciliation(orgId, "2026-12-06"); // duplicate run, same day
    const alerts = await adminDb().collection(`orgs/${orgId}/notifications`).where("type", "==", "RECONCILIATION").get();
    expect(alerts.size).toBe(1);
    expect(alerts.docs[0]!.get("userId")).toBe(ownerId);
    expect((await adminDb().doc(`orgs/${orgId}/stockBalances/${ib}__${loc}`).get()).get("onHand")).toBe(5000);
  });

  it("upload-session sweep: removes abandoned partial objects, keeps finished ones, ignores fresh sessions", async () => {
    const now = Date.now();
    const mk = async (status: string, expiresAt: number, withObject: boolean, withAttachment = false) => {
      const attachmentId = randomUUID();
      const storagePath = attachmentObjectPath(orgId, "project", "p1", attachmentId);
      const sessionId = randomUUID();
      await adminDb().doc(`orgs/${orgId}/${COL.uploadSessions}/${sessionId}`).create({ status, attachmentId, storagePath, expiresAt: Timestamp.fromMillis(expiresAt) });
      if (withObject) await adminBucket().file(storagePath).save(Buffer.from(pngBytes("x")));
      if (withAttachment) await adminDb().doc(`orgs/${orgId}/attachments/${attachmentId}`).create({ deleted: false });
      return { sessionId, storagePath };
    };
    const abandoned = await mk("OPEN", now - 3 * 3600_000, true);
    const finished = await mk("OPEN", now - 3 * 3600_000, true, true);
    const fresh = await mk("OPEN", now + 20 * 60_000, true);
    const graceful = await mk("OPEN", now - 10 * 60_000, true); // expired 10 min ago: still inside the 1 h grace
    const ancient = await mk("COMPLETED", now - 40 * 24 * 3600_000, false);

    const res = await maintenance.sweepUploadSessions(adminDb(), adminBucket(), now);
    expect(res).toMatchObject({ changed: 3, objectsDeleted: 1, truncated: false });
    const status = async (s: { sessionId: string }) => (await adminDb().doc(`orgs/${orgId}/${COL.uploadSessions}/${s.sessionId}`).get()).get("status");
    expect(await status(abandoned)).toBe("EXPIRED");
    expect((await adminBucket().file(abandoned.storagePath).exists())[0]).toBe(false);
    expect(await status(finished)).toBe("COMPLETED");
    expect((await adminBucket().file(finished.storagePath).exists())[0]).toBe(true);
    expect(await status(fresh)).toBe("OPEN");
    expect(await status(graceful)).toBe("OPEN");
    expect((await adminBucket().file(fresh.storagePath).exists())[0]).toBe(true);
    expect((await adminDb().doc(`orgs/${orgId}/${COL.uploadSessions}/${ancient.sessionId}`).get()).exists).toBe(false);
    // Repeating the sweep changes nothing.
    expect((await maintenance.sweepUploadSessions(adminDb(), adminBucket(), now)).changed).toBe(0);
  });

  it("orphan report is read-only, ignores young objects and objects that have metadata", async () => {
    const withDoc = attachmentObjectPath(orgId, "grn", "g1", "att-ok");
    const orphan = attachmentObjectPath(orgId, "grn", "g1", "att-orphan");
    await adminBucket().file(withDoc).save(Buffer.from(pngBytes("a")));
    await adminBucket().file(orphan).save(Buffer.from(pngBytes("b")));
    await adminBucket().file(`orgs/${orgId}/thumbs/att-ok.webp`).save(Buffer.from("thumb"));
    await adminDb().doc(`orgs/${orgId}/attachments/att-ok`).create({ deleted: false });
    const now = Date.now();
    expect((await maintenance.reportOrphans(adminDb(), adminBucket(), now)).orphans).toEqual([]); // < 48 h old
    const later = await maintenance.reportOrphans(adminDb(), adminBucket(), now + 3 * 24 * 3600_000);
    expect(later.orphans).toEqual([orphan]);
    expect((await adminBucket().file(orphan).exists())[0]).toBe(true); // reported, never deleted
  });

  it("auth sweep removes only long-expired sessions and stale attempt counters", async () => {
    const now = Date.now();
    const s = (id: string, abs: number) => adminDb().doc(`orgs/${orgId}/sessions/${id}`).create({ userId: ownerId, absoluteExpiresAt: Timestamp.fromMillis(abs) });
    await s("old", now - 3 * 24 * 3600_000);
    await s("recent", now - 3600_000);
    await s("live", now + 3600_000);
    await adminDb().doc("rateLimits/stale").create({ hits: [], updatedAt: Timestamp.fromMillis(now - 5 * 24 * 3600_000) });
    await adminDb().doc("rateLimits/active").create({ hits: [], updatedAt: Timestamp.fromMillis(now) });
    expect((await maintenance.sweepAuthArtifacts(adminDb(), now)).changed).toBe(2);
    const ids = (await adminDb().collection(`orgs/${orgId}/sessions`).get()).docs.map((d) => d.id).sort();
    expect(ids).toContain("live");
    expect(ids).toContain("recent");
    expect(ids).not.toContain("old");
    expect((await adminDb().doc("rateLimits/active").get()).exists).toBe(true);
    expect((await adminDb().doc("rateLimits/stale").get()).exists).toBe(false);
  });

  it("functions: the schedule period is derived from the SCHEDULE time (retries ask for the same run) and failures surface for retry", async () => {
    expect(functionJobs.istDay("2026-12-05T20:45:00Z")).toBe("2026-12-06");
    expect(functionJobs.istDay("2026-12-05T02:00:00Z")).toBe("2026-12-05");
    const calls: { url: string; body: string; auth: string }[] = [];
    const ok = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: String(init.body), auth: String((init.headers as Record<string, string>).Authorization) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    await functionJobs.callAppJob("https://app.example.com/", "s".repeat(40), "reminders", "2026-12-05", ok);
    expect(calls[0]).toMatchObject({ url: "https://app.example.com/api/internal/jobs/reminders", body: '{"period":"2026-12-05"}', auth: `Bearer ${"s".repeat(40)}` });
    const down = (async () => new Response("bad gateway", { status: 502 })) as unknown as typeof fetch;
    await expect(functionJobs.callAppJob("https://app.example.com", "s".repeat(40), "reconcile", "2026-12-05", down)).rejects.toThrow(/HTTP 502/);
  });

  it("job endpoint: closed without a secret, rejects a wrong one, runs with the right one and is idempotent", async () => {
    const { POST } = await import("@/app/api/internal/jobs/[job]/route");
    const call = (job: string, auth?: string, body: unknown = { period: "2026-12-05" }) =>
      POST(new Request(`http://localhost/api/internal/jobs/${job}`, { method: "POST", headers: auth ? { authorization: auth, "content-type": "application/json" } : {}, body: JSON.stringify(body) }) as never, { params: Promise.resolve({ job }) });
    delete process.env.JOB_SECRET;
    expect((await call("reminders", "Bearer x")).status).toBe(503);
    process.env.JOB_SECRET = "k".repeat(40);
    try {
      expect((await call("reminders")).status).toBe(401);
      expect((await call("reminders", `Bearer ${"z".repeat(40)}`)).status).toBe(401);
      expect((await call("reminders", `Bearer ${"z".repeat(10)}`)).status).toBe(401);
      expect((await call("nope", `Bearer ${"k".repeat(40)}`)).status).toBe(404);
      await task("due", { dueDate: "2026-12-05" });
      const res = await call("reminders", `Bearer ${"k".repeat(40)}`);
      expect(res.status).toBe(200);
      const json = (await res.json()) as { results: Record<string, { status: string }> };
      expect(json.results[orgId]!.status).toBe("done");
      const second = (await (await call("reminders", `Bearer ${"k".repeat(40)}`)).json()) as { results: Record<string, { status: string }> };
      expect(second.results[orgId]!.status).toBe("already-done");
      expect((await adminDb().collection(`orgs/${orgId}/notifications`).where("type", "==", "TASK_DUE_TODAY").get()).size).toBe(1);
    } finally {
      delete process.env.JOB_SECRET;
    }
  });

  it("functions and the app agree on where attachments live", async () => {
    // maintenance.ts hard-codes the path layout; this keeps it honest.
    const p = attachmentObjectPath("org1", "grn", "g1", "a1").split("/");
    expect(p).toHaveLength(6);
    expect([p[0], p[2]]).toEqual(["orgs", "attachments"]);
  });
});
