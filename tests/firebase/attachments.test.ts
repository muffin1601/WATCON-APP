import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { clearFirestore, hasEmulators, pdfBytes, pngBytes } from "./helpers";

/**
 * Attachment service on the Firebase emulators (Firestore + Storage, project demo-watcon).
 * Skipped unless started through `npm run test:firebase`.
 */
describe.skipIf(!hasEmulators)("Firebase attachment service (emulator)", async () => {
  const svc = await import("@/lib/firebase/attachments");
  const { adminBucket, adminDb } = await import("@/lib/firebase/admin");
  const actor = { id: "user-1", organizationId: "org-a" };
  const other = { id: "user-9", organizationId: "org-b" };
  const base = { entityType: "grn", entityId: "grn-1", projectId: "proj-1", category: "MATERIAL_PHOTO" };

  beforeEach(async () => {
    await clearFirestore();
    await adminBucket().deleteFiles({ force: true });
  });
  afterAll(async () => {
    if (hasEmulators) await adminBucket().deleteFiles({ force: true });
  });

  it("stores a receipt photo privately with metadata, hash and audit entry", async () => {
    const bytes = pngBytes("truck unloading");
    const rec = await svc.storeAttachment(actor, { ...base, fileName: "../../IMG 001.PNG", bytes });
    expect(rec).toMatchObject({ entityType: "grn", entityId: "grn-1", mimeType: "image/png", sizeBytes: bytes.length, locked: false, uploadedById: "user-1" });
    expect(rec.fileName).toBe("IMG 001.PNG");
    expect(rec.storagePath).toBe(`orgs/org-a/attachments/grn/grn-1/${rec.id}`);
    expect(rec.createdAt).toBeInstanceOf(Date);

    const [meta] = await adminBucket().file(rec.storagePath).getMetadata();
    expect(meta.contentType).toBe("image/png");
    expect(meta.metadata?.sha256).toBe(rec.sha256);

    const { bytes: back } = await svc.readAttachmentBytes(actor, rec.id);
    expect(new Uint8Array(back)).toEqual(bytes);

    const audit = await adminDb().collection("orgs/org-a/auditLog").where("entityId", "==", rec.id).get();
    expect(audit.docs.map((d) => d.get("action"))).toEqual(["attachment.upload"]);
  });

  it("detects the real type from the bytes and enforces size / emptiness", async () => {
    const pdf = await svc.storeAttachment(actor, { ...base, category: "SUPPLIER_CHALLAN", fileName: "challan.jpg", bytes: pdfBytes() });
    expect(pdf.mimeType).toBe("application/pdf");
    expect(pdf.fileName).toBe("challan.jpg.pdf");

    const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03]);
    await expect(svc.storeAttachment(actor, { ...base, fileName: "photo.png", bytes: exe })).rejects.toMatchObject({ code: "TYPE_NOT_ALLOWED" });
    await expect(svc.storeAttachment(actor, { ...base, fileName: "a.png", bytes: new Uint8Array() })).rejects.toMatchObject({ code: "EMPTY" });

    const prev = process.env.MAX_UPLOAD_MB;
    process.env.MAX_UPLOAD_MB = "1";
    try {
      const big = new Uint8Array(1024 * 1024 + 1);
      big.set(pngBytes());
      await expect(svc.storeAttachment(actor, { ...base, fileName: "big.png", bytes: big })).rejects.toMatchObject({ code: "TOO_LARGE" });
    } finally {
      if (prev === undefined) delete process.env.MAX_UPLOAD_MB;
      else process.env.MAX_UPLOAD_MB = prev;
    }
    const [files] = await adminBucket().getFiles();
    expect(files).toHaveLength(1); // only the valid PDF reached Storage
  });

  it("rejects unsafe targets before touching Storage", async () => {
    await expect(svc.storeAttachment(actor, { ...base, entityId: "../x", fileName: "a.png", bytes: pngBytes() })).rejects.toMatchObject({ code: "INVALID" });
    await expect(svc.storeAttachment(actor, { ...base, entityType: "GRN/../", fileName: "a.png", bytes: pngBytes() })).rejects.toMatchObject({ code: "INVALID" });
    const [files] = await adminBucket().getFiles();
    expect(files).toHaveLength(0);
  });

  it("stores a repeated submit once (idempotency), including concurrent repeats", async () => {
    const input = { ...base, fileName: "p.png", bytes: pngBytes("same"), idempotencyKey: "submit-123" };
    const [a, b] = await Promise.all([svc.storeAttachment(actor, input), svc.storeAttachment(actor, input)]);
    const c = await svc.storeAttachment(actor, input);
    expect(new Set([a.id, b.id, c.id]).size).toBe(1);
    expect(await svc.listAttachments(actor, "grn", "grn-1")).toHaveLength(1);
    const [files] = await adminBucket().getFiles();
    expect(files).toHaveLength(1);
  });

  it("lists newest first, hides archived files, and keeps locked proof", async () => {
    const first = await svc.storeAttachment(actor, { ...base, fileName: "1.png", bytes: pngBytes("1") });
    const second = await svc.storeAttachment(actor, { ...base, fileName: "2.png", bytes: pngBytes("2") });
    expect((await svc.listAttachments(actor, "grn", "grn-1")).map((r) => r.id)).toEqual([second.id, first.id]);

    await expect(svc.archiveAttachment(actor, first.id, "")).rejects.toMatchObject({ code: "INVALID" });
    await svc.archiveAttachment(actor, first.id, "wrong photo");
    expect((await svc.listAttachments(actor, "grn", "grn-1")).map((r) => r.id)).toEqual([second.id]);
    await expect(svc.getAttachment(actor, first.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Bytes are kept (archive, never delete).
    const [exists] = await adminBucket().file(first.storagePath).exists();
    expect(exists).toBe(true);

    await adminDb().runTransaction(async (tx) => svc.lockAttachmentsInTx(tx, actor.organizationId, [second.id]));
    await expect(svc.archiveAttachment(actor, second.id, "try to remove proof")).rejects.toMatchObject({ code: "LOCKED" });
  });

  it("fails the integrity check when stored bytes were altered", async () => {
    const rec = await svc.storeAttachment(actor, { ...base, fileName: "p.png", bytes: pngBytes("original") });
    await adminBucket().file(rec.storagePath).save(Buffer.from(pngBytes("tampered")), { resumable: false });
    await expect(svc.readAttachmentBytes(actor, rec.id)).rejects.toMatchObject({ code: "INTEGRITY" });
  });

  it("isolates organizations structurally", async () => {
    const rec = await svc.storeAttachment(actor, { ...base, fileName: "p.png", bytes: pngBytes() });
    await expect(svc.getAttachment(other, rec.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await svc.listAttachments(other, "grn", "grn-1")).toEqual([]);
  });

});
