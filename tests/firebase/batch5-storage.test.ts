import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators, pdfBytes, pngBytes } from "./helpers";
import { freshInstall, memberSession, signIn } from "./fixtures";

/**
 * Batch 5 — Cloud Storage workflows on the emulators (demo-watcon only):
 * upload sessions (open → bytes → validate → attachment), rejection + cleanup, idempotent completion, replace race,
 * private access, thumbnails, product images, company logo / signature in Storage, project documents pagination.
 *
 * The emulator has no signing key, so uploads run in "proxy" mode (the app writes the bytes the browser PUT).
 * Everything AFTER the bytes land — existence, size, type sniffing, hashing, metadata transaction — is the same
 * code as the signed-URL mode. Signed URLs themselves are not exercised here (see PROGRESS.md "Not verified").
 */
describe.skipIf(!hasEmulators)("Cloud Storage workflows (emulator)", async () => {
  const docs = await import("@/modules/documents/attachments");
  const uploads = await import("@/lib/firebase/uploads");
  const { adminBucket, adminDb } = await import("@/lib/firebase/admin");
  const { COL, attachmentObjectPath, thumbObjectPath } = await import("@/lib/firebase/paths");
  const { ref } = await import("@/lib/firebase/store");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let orgId: string;
  let projectId: string;
  let itemId: string;

  const start = (actor: Actor, bytes: Uint8Array, extra: Record<string, unknown> = {}) =>
    docs.startUpload(actor, { entityType: "project", entityId: projectId, category: "MATERIAL_PHOTO", fileName: "site.png", sizeBytes: bytes.length, declaredType: "image/png", ...extra });
  const send = async (actor: Actor, sessionId: string, bytes: Uint8Array) => docs.receiveUpload(actor, sessionId, bytes);
  const fullUpload = async (actor: Actor, bytes: Uint8Array, extra: Record<string, unknown> = {}) => {
    const t = await start(actor, bytes, extra);
    await send(actor, t.sessionId, bytes);
    return { t, done: await docs.completeUpload(actor, t.sessionId) };
  };
  const realPng = async (w = 1200, h = 900) => {
    const sharp = (await import("sharp")).default;
    return new Uint8Array(await sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 40, b: 40 } } }).png().toBuffer());
  };

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    await adminBucket().deleteFiles({ force: true });
    const projects = await import("@/modules/projects/service");
    projectId = (await projects.createProject(sa, { name: "Tower B", siteAddress: "Plot 9, Pune", description: "Fit-out", priority: "MEDIUM", status: "PLANNING", memberIds: [] })).id;
    const inventory = await import("@/modules/inventory/service");
    itemId = (await inventory.createItem(sa, { name: "MCB 16A", category: "Electrical", unit: "NOS", description: "", status: "ACTIVE" } as never)).id;
  });

  it("upload session: bytes → validated → attachment with hash, audit and a completed session; completion is idempotent", async () => {
    const bytes = pngBytes(randomUUID());
    const { t, done } = await fullUpload(sa, bytes);
    expect(t.mode).toBe("proxy");
    expect(t.url).toBe(`/api/attachments/uploads/${t.sessionId}`);
    expect(done.fileName).toBe("site.png");

    const rec = await (await import("@/lib/firebase/attachments")).getAttachment(sa, done.id);
    expect(rec).toMatchObject({ entityType: "project", entityId: projectId, mimeType: "image/png", sizeBytes: bytes.length, storagePath: attachmentObjectPath(orgId, "project", projectId, done.id) });
    const [meta] = await adminBucket().file(rec.storagePath).getMetadata();
    expect(meta.contentType).toBe("image/png");
    expect(meta.metadata?.sha256).toBe(rec.sha256);
    const session = (await ref(orgId, COL.uploadSessions, t.sessionId).get()).data()!;
    expect(session).toMatchObject({ status: "COMPLETED", attachmentId: done.id });
    expect((await adminDb().collection(`orgs/${orgId}/auditLog`).where("entityId", "==", done.id).get()).size).toBe(1);

    // Retrying "complete" (lost response) returns the same file and writes nothing new.
    const again = await docs.completeUpload(sa, t.sessionId);
    expect(again.id).toBe(done.id);
    expect((await adminDb().collection(`orgs/${orgId}/attachments`).get()).size).toBe(1);
    expect((await adminDb().collection(`orgs/${orgId}/auditLog`).where("entityId", "==", done.id).get()).size).toBe(1);
    // Listed with the other files of the record.
    expect((await docs.listAttachments(sa, "project", projectId)).items.map((i) => i.id)).toEqual([done.id]);
  });

  it("validation: wrong type, wrong size, empty, missing object, announced-but-oversize are refused and cleaned up", async () => {
    // Real type comes from the bytes: an executable named .png is refused and its object deleted.
    const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
    const t1 = await start(sa, exe);
    await send(sa, t1.sessionId, exe);
    await expect(docs.completeUpload(sa, t1.sessionId)).rejects.toThrow(/Allowed types/);
    expect((await adminBucket().file(t1.url ? attachmentObjectPath(orgId, "project", projectId, t1.attachmentId) : "x").exists())[0]).toBe(false);
    expect((await ref(orgId, COL.uploadSessions, t1.sessionId).get()).get("status")).toBe("REJECTED");
    await expect(docs.completeUpload(sa, t1.sessionId)).rejects.toThrow(/cancelled or has expired/);

    // Announced size ≠ bytes: refused by the proxy; an object substituted behind the server's back is caught at completion.
    const bytes = pngBytes("a");
    const t2 = await start(sa, bytes);
    await expect(send(sa, t2.sessionId, pngBytes("a-bigger-file"))).rejects.toThrow(/size changed/);
    const path2 = attachmentObjectPath(orgId, "project", projectId, t2.attachmentId);
    await adminBucket().file(path2).save(Buffer.from(pngBytes("substituted-and-longer")));
    await expect(docs.completeUpload(sa, t2.sessionId)).rejects.toThrow(/incomplete/);
    expect((await adminBucket().file(path2).exists())[0]).toBe(false);

    // Never uploaded: nothing to verify → retryable error, no attachment.
    const t3 = await start(sa, bytes);
    await expect(docs.completeUpload(sa, t3.sessionId)).rejects.toThrow(/did not reach storage/);
    // Announced size above the limit / empty / disallowed extension are refused before anything moves.
    await expect(start(sa, bytes, { sizeBytes: uploads.uploadLimitBytes() + 1 })).rejects.toThrow(/MB or smaller|larger than/);
    await expect(start(sa, bytes, { sizeBytes: 0 })).rejects.toThrow();
    await expect(start(sa, bytes, { fileName: "run.exe", declaredType: "application/x-msdownload" })).rejects.toThrow(/Allowed/);
    expect((await adminDb().collection(`orgs/${orgId}/attachments`).get()).size).toBe(0);
  });

  it("sessions are private to the uploader and need access to the record", async () => {
    const bytes = pngBytes("p");
    const t = await start(sa, bytes);
    const viewer = await memberSession(sa, "VIEWER");
    await expect(send(viewer.user, t.sessionId, bytes)).rejects.toThrow(/not found/i);
    await expect(docs.completeUpload(viewer.user, t.sessionId)).rejects.toThrow(/not found/i);
    // A viewer cannot even open a session on a record they may not edit.
    await expect(start(viewer.user, bytes)).rejects.toThrow();
    // The owner's session still works afterwards.
    await send(sa, t.sessionId, bytes);
    expect((await docs.completeUpload(sa, t.sessionId)).id).toBe(t.attachmentId);
    // Cancel removes a partial upload.
    const t2 = await start(sa, bytes);
    await send(sa, t2.sessionId, bytes);
    await docs.abandonUpload(sa, t2.sessionId);
    expect((await adminBucket().file(attachmentObjectPath(orgId, "project", projectId, t2.attachmentId)).exists())[0]).toBe(false);
    await expect(docs.completeUpload(sa, t2.sessionId)).rejects.toThrow();
  });

  it("replacing a file: version chain, old version flagged superseded, two concurrent replacements → one wins and the loser's bytes are removed", async () => {
    const { done: v1 } = await fullUpload(sa, pngBytes("v1"));
    const { done: v2 } = await fullUpload(sa, pngBytes("v2"), { replacesId: v1.id });
    expect(v2.version).toBe(2);
    expect((await ref(orgId, COL.attachments, v1.id).get()).get("superseded")).toBe(true);
    expect((await docs.listAttachments(sa, "project", projectId)).items.map((i) => i.id)).toEqual([v2.id]);

    // Two people replace v2 at the same moment.
    const a = await start(sa, pngBytes("a"), { replacesId: v2.id });
    const b = await start(sa, pngBytes("b"), { replacesId: v2.id });
    await Promise.all([send(sa, a.sessionId, pngBytes("a")), send(sa, b.sessionId, pngBytes("b"))]);
    const results = await Promise.allSettled([docs.completeUpload(sa, a.sessionId), docs.completeUpload(sa, b.sessionId)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const loser = results[0]!.status === "rejected" ? a : b;
    expect((await adminBucket().file(attachmentObjectPath(orgId, "project", projectId, loser.attachmentId)).exists())[0]).toBe(false);
    expect((await docs.listAttachments(sa, "project", projectId)).items).toHaveLength(1);
  });

  it("thumbnails: authorised, small WebP generated once from the integrity-checked original and cached privately", async () => {
    const big = await realPng();
    const { done } = await fullUpload(sa, big);
    const first = await docs.readThumbnail(sa, done.id);
    expect(first.bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(first.bytes.subarray(8, 12).toString("ascii")).toBe("WEBP");
    expect(first.bytes.length).toBeLessThan(big.length);
    const sharp = (await import("sharp")).default;
    const meta = await sharp(first.bytes).metadata();
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(360);
    expect((await adminBucket().file(thumbObjectPath(orgId, done.id)).exists())[0]).toBe(true);
    // Second request is served from the cached object (same bytes).
    expect((await docs.readThumbnail(sa, done.id)).bytes.equals(first.bytes)).toBe(true);
    // PDFs have no thumbnail; a user without access gets "not found".
    const { done: pdf } = await fullUpload(sa, pdfBytes("doc"), { fileName: "plan.pdf", declaredType: "application/pdf" });
    await expect(docs.readThumbnail(sa, pdf.id)).rejects.toThrow();
    const stranger = await memberSession(sa, "VIEWER", {});
    await expect(docs.readThumbnail({ ...stranger.user, organizationId: "other-org" } as Actor, done.id)).rejects.toThrow();
  });

  it("downloads: small files stream with integrity, files above the response limit would be handed a short-lived URL only after access", async () => {
    const { done } = await fullUpload(sa, pngBytes("d"));
    expect(await docs.downloadPlan(sa, done.id)).toEqual({ kind: "stream" }); // emulator: no signing → stream
    const file = await docs.readAttachment(sa, done.id);
    expect(file.fileName).toBe("site.png");
    // Corrupt the stored object → integrity check refuses to serve it.
    await adminBucket().file(attachmentObjectPath(orgId, "project", projectId, done.id)).save(Buffer.from(pngBytes("tampered")));
    await expect(docs.readAttachment(sa, done.id)).rejects.toThrow(/integrity/);
  });

  it("product images: item attachments with a PRODUCT_IMAGE category; only item managers upload, everyone who can view stock sees them", async () => {
    const png = await realPng(400, 400);
    const t = await docs.startUpload(sa, { entityType: "item", entityId: itemId, category: "PRODUCT_IMAGE", fileName: "mcb.png", sizeBytes: png.length, declaredType: "image/png" });
    await docs.receiveUpload(sa, t.sessionId, png);
    const done = await docs.completeUpload(sa, t.sessionId);
    const list = await docs.listAttachments(sa, "item", itemId);
    expect(list.items.map((i) => [i.id, i.category])).toEqual([[done.id, "PRODUCT_IMAGE"]]);
    expect(list.canUpload).toBe(true);
    const viewer = await memberSession(sa, "VIEWER");
    const seen = await docs.listAttachments(viewer.user, "item", itemId);
    expect(seen.items).toHaveLength(1);
    expect(seen.canUpload).toBe(false);
    await expect(docs.startUpload(viewer.user, { entityType: "item", entityId: itemId, category: "PRODUCT_IMAGE", fileName: "x.png", sizeBytes: png.length, declaredType: "image/png" })).rejects.toThrow();
    expect((await docs.readThumbnail(viewer.user, done.id)).bytes.length).toBeGreaterThan(0);
  });

  it("company logo, signature and stamp live in Storage: documents hold a reference, screens a cacheable URL, PDFs the bytes", async () => {
    const settings = await import("@/modules/settings/service");
    const branding = await import("@/modules/settings/branding");
    const { brandRefOf, readBrandImage } = await import("@/lib/firebase/branding");
    const png = Buffer.from(await realPng(300, 100));
    const dataUrl = `data:image/png;base64,${png.toString("base64")}`;

    const org = await settings.updateCompany(sa, { name: "Watcon Test Co", legalName: "", address: "", phone: "", email: "", logoDataUrl: dataUrl });
    expect(org.logoDataUrl).toMatch(/^\/api\/branding\/logo\?v=[0-9a-f]{16}$/);
    const raw = (await adminDb().doc(`orgs/${orgId}`).get()).data()!;
    expect(raw.logoDataUrl).toBeNull(); // no base64 inside the document any more
    const logo = brandRefOf(raw.logoRef)!;
    expect((await readBrandImage(logo)).bytes.equals(png)).toBe(true);
    expect((await adminBucket().file(logo.path).exists())[0]).toBe(true);

    // The form echoes the URL back on every save: the logo must stay untouched.
    const kept = await settings.updateCompany(sa, { name: "Watcon Test Co 2", legalName: "", address: "", phone: "", email: "", logoDataUrl: org.logoDataUrl });
    expect(kept.logoDataUrl).toBe(org.logoDataUrl);
    // A non-image / oversized upload is refused with a field error.
    await expect(settings.updateCompany(sa, { name: "X Co", logoDataUrl: `data:image/png;base64,${Buffer.from("not an image").toString("base64")}` })).rejects.toThrow(/valid PNG or JPEG/);
    // Removing clears the reference.
    expect((await settings.updateCompany(sa, { name: "Watcon Test Co", logoDataUrl: null })).logoDataUrl).toBeNull();

    await branding.updateBranding(sa, { website: "", signatoryName: "A. Owner", signatureDataUrl: dataUrl, stampDataUrl: null });
    const b1 = await branding.getBranding(orgId);
    expect(b1.signatureDataUrl).toMatch(/^\/api\/branding\/signature\?v=/);
    expect(b1.stampDataUrl).toBeNull();
    const settingsDoc = (await adminDb().doc(`orgs/${orgId}/settings/org`).get()).data()!;
    expect(settingsDoc.signatureDataUrl).toBeNull();
    expect(brandRefOf(settingsDoc.signatureRef)).not.toBeNull();
    // Saving the form again (URL echoed) keeps the signature.
    await branding.updateBranding(sa, { signatoryName: "A. Owner", signatureDataUrl: b1.signatureDataUrl, stampDataUrl: null });
    expect((await branding.getBranding(orgId)).signatureDataUrl).toBe(b1.signatureDataUrl);
    // PDFs resolve the bytes from Storage.
    const { loadPdfOrg } = await import("@/modules/documents/pdf-kit");
    const pdfOrg = await loadPdfOrg(orgId);
    expect(pdfOrg.signatory.signatureDataUrl).toBe(dataUrl);
  });

  it("project documents are paginated in the query (count + page), newest versions only, category filter, visibility by record type", async () => {
    for (let i = 0; i < 5; i++) await fullUpload(sa, pngBytes(`photo-${i}`));
    for (let i = 0; i < 2; i++) await fullUpload(sa, pdfBytes(`doc-${i}`), { category: "QUOTATION", fileName: `q${i}.pdf`, declaredType: "application/pdf" });
    const { done: old } = await fullUpload(sa, pngBytes("old"));
    await fullUpload(sa, pngBytes("new"), { replacesId: old.id });
    const all = await docs.listProjectDocuments(sa, projectId, {});
    expect(all.total).toBe(8); // 5 + 2 + (old superseded → only "new")... 5 photos + 2 quotes + 1 new
    const photos = await docs.listProjectDocuments(sa, projectId, { category: "MATERIAL_PHOTO" });
    expect(photos.total).toBe(6);
    expect(photos.rows).toHaveLength(6);
    expect(all.rows.every((r) => r.id !== old.id)).toBe(true);
    // newest first
    const times = all.rows.map((r) => r.createdAt);
    expect([...times].sort().reverse()).toEqual(times);
  });
});
