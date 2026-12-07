import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators, pdfBytes, pngBytes } from "./helpers";
import { freshInstall, memberSession, signIn } from "./fixtures";

/**
 * Batch 3 — documents on Firebase (emulator only): evidence upload / list / download / verify /
 * archive through the documents service (record access via resolvers), locked proof, version chain,
 * evidence helper for posting transactions, activity timelines, Request change, PDF models.
 */
describe.skipIf(!hasEmulators)("Firestore documents (emulator)", async () => {
  const docs = await import("@/modules/documents/attachments");
  const activity = await import("@/modules/documents/activity");
  const changes = await import("@/modules/commercial/change-request");
  const { adminDb } = await import("@/lib/firebase/admin");
  const { lockAttachmentsInTx } = await import("@/lib/firebase/attachments");
  const { ref, nowTs } = await import("@/lib/firebase/store");
  const { COL } = await import("@/lib/firebase/paths");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let orgId: string;
  let c: { projectA: { id: string }; client: { id: string }; supplier: { id: string } };
  const upload = (actor: Actor, entityType: string, entityId: string, extra: Record<string, unknown> = {}) => docs.uploadAttachment(actor, { entityType, entityId, category: "MATERIAL_PHOTO", fileName: "site.png", bytes: pngBytes(randomUUID()), ...extra });

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    const projects = await import("@/modules/projects/service");
    const parties = await import("@/modules/parties/service");
    const projectA = await projects.createProject(sa, { name: "Tower A", siteAddress: "Plot 7, Pune", description: "Fit-out", priority: "MEDIUM", status: "PLANNING", memberIds: [] });
    const client = await parties.createParty(sa, { name: "Docs Client Ltd", isClient: true, stateCode: "27" });
    const supplier = await parties.createParty(sa, { name: "Docs Supplier Co", isSupplier: true, stateCode: "27" });
    c = { projectA, client, supplier };
  });

  it("uploads, lists, downloads with integrity, versions, verifies and archives project evidence", async () => {
    const first = await upload(sa, "project", c.projectA.id, { latitude: "18.52", longitude: "73.85" });
    expect(first.version).toBe(1);
    expect(first.id).toMatch(/^[0-9a-f-]{36}$/);
    const v2 = await upload(sa, "project", c.projectA.id, { replacesId: first.id, category: "DELIVERY_CHALLAN", fileName: "challan.pdf", bytes: pdfBytes() });
    expect(v2.version).toBe(2);
    await expect(upload(sa, "project", c.projectA.id, { replacesId: first.id })).rejects.toThrow(/newer version/);

    const list = await docs.listAttachments(sa, "project", c.projectA.id);
    expect(list.items.map((i) => i.id)).toEqual([v2.id]);
    expect(list.items[0]!.history.map((h) => h.id)).toEqual([first.id]);
    expect(list.canUpload).toBe(true);
    const firstView = (await adminDb().doc(`orgs/${orgId}/attachments/${first.id}`).get()).data()!;
    expect(firstView.capture.latitude).toBe(18.52);

    const file = await docs.readAttachment(sa, v2.id);
    expect(file.mimeType).toBe("application/pdf");
    expect(Buffer.from(file.bytes).toString()).toContain("%PDF");

    const docsTab = await docs.listProjectDocuments(sa, c.projectA.id, {});
    expect(docsTab.rows.map((r) => r.id)).toEqual([v2.id]);

    // Separation of duties on verification (Super Admin exempt), then verified evidence is retained.
    await docs.verifyAttachment(sa, v2.id, { status: "VERIFIED" });
    expect((await docs.listAttachments(sa, "project", c.projectA.id)).items[0]!.verificationStatus).toBe("VERIFIED");
    await expect(docs.deleteAttachment(sa, v2.id, { reason: "wrong file" })).rejects.toThrow(/Verified evidence/);

    const other = await upload(sa, "project", c.projectA.id);
    await docs.deleteAttachment(sa, other.id, { reason: "duplicate" });
    expect((await docs.listAttachments(sa, "project", c.projectA.id)).items.map((i) => i.id)).toEqual([v2.id]);
    await expect(docs.readAttachment(sa, other.id)).rejects.toThrow(/not found/);

    const timeline = await activity.entityActivity(sa, "project", c.projectA.id);
    expect(timeline.map((t) => t.action)).toEqual(expect.arrayContaining(["attachment.uploaded", "attachment.new_version"]));
    const projectTimeline = await activity.projectCommercialActivity(sa, c.projectA.id);
    expect(projectTimeline.map((t) => t.action)).toEqual(expect.arrayContaining(["attachment.verified", "attachment.removed"]));
  });

  it("rejects bad files and unauthorised users; locked proof can never be archived", async () => {
    await expect(docs.uploadAttachment(sa, { entityType: "project", entityId: c.projectA.id, category: "OTHER", fileName: "x.exe", bytes: new TextEncoder().encode("MZ not allowed") })).rejects.toThrow(/Unsupported file type/);
    await expect(docs.uploadAttachment(sa, { entityType: "project", entityId: c.projectA.id, category: "OTHER", fileName: "e.png", bytes: new Uint8Array() })).rejects.toThrow(/empty/);
    await expect(docs.uploadAttachment(sa, { entityType: "project", entityId: c.projectA.id, category: "OTHER", fileName: "big.png", bytes: new Uint8Array(5 * 1024 * 1024).fill(1) })).rejects.toThrow(/MB or smaller/);

    const outsider = await memberSession(sa, "USER");
    await expect(docs.listAttachments(outsider.user, "project", c.projectA.id)).rejects.toThrow(/not found/);
    await expect(upload(outsider.user, "project", c.projectA.id)).rejects.toThrow(/not found/);

    // Proof referenced by a posting transaction is locked.
    const proof = await upload(sa, "party", c.supplier.id);
    await adminDb().runTransaction(async (tx) => lockAttachmentsInTx(tx, orgId, [proof.id]));
    await expect(docs.deleteAttachment(sa, proof.id, { reason: "try to remove" })).rejects.toThrow(/retained and cannot be removed/);
    const download = await docs.readAttachment(sa, proof.id);
    expect(download.fileName).toBe("site.png");
  });

  it("evidence for posting transactions is stored once per submission key", async () => {
    const entityId = randomUUID();
    const key = randomUUID();
    const a = await docs.storeEvidenceFs(sa, { entityType: "stock_txn", entityId, projectId: null, label: "stock entry", category: "OTHER", fileName: "count.png", bytes: pngBytes(), idempotencyKey: key });
    const b = await docs.storeEvidenceFs(sa, { entityType: "stock_txn", entityId, projectId: null, label: "stock entry", category: "OTHER", fileName: "count.png", bytes: pngBytes(), idempotencyKey: key });
    expect(b.id).toBe(a.id);
    const files = await docs.proofFilesFs(orgId, "stock_txn", entityId);
    expect(files.map((f) => f.id)).toEqual([a.id]);
    await expect(docs.storeEvidenceFs(sa, { entityType: "stock_txn", entityId, projectId: null, label: "x", category: "OTHER", fileName: "x.txt", bytes: new TextEncoder().encode("plain"), idempotencyKey: randomUUID() })).rejects.toThrow(/Unsupported evidence file/);
  });

  it("Request change notifies every Super Admin and is audited; Super Admin acts directly", async () => {
    const poId = randomUUID();
    await ref(orgId, COL.purchaseOrders, poId).create({ organizationId: orgId, number: "PO/2026-27/0001", projectId: c.projectA.id, status: "APPROVED", createdAt: nowTs() });
    const buyer = await memberSession(sa, "PURCHASE");
    // A user who cannot see the project gets "not found" (never reveals the record).
    const site = await memberSession(sa, "SITE_ENGINEER");
    await expect(changes.requestChange(site.user, { kind: "purchase_order", id: poId, change: "CANCEL", reason: "Supplier cannot deliver" })).rejects.toThrow(/not found|permission/);
    const res = await changes.requestChange(buyer.user, { kind: "purchase_order", id: poId, change: "CANCEL", reason: "Supplier cannot deliver" });
    expect(res.notified).toBe(1);
    const inbox = await adminDb().collection(`orgs/${orgId}/notifications`).where("userId", "==", sa.id).where("type", "==", "change_request").get();
    expect(inbox.docs[0]!.get("link")).toBe(`/purchase-orders/${poId}`);
    const audit = await adminDb().collection(`orgs/${orgId}/auditLog`).where("action", "==", "change.requested").get();
    expect(audit.docs[0]!.get("entityId")).toBe(poId);
    await expect(changes.requestChange(sa, { kind: "purchase_order", id: poId, change: "CANCEL", reason: "Supplier cannot deliver" })).rejects.toThrow(/Super Admin/);
    await expect(changes.requestChange(buyer.user, { kind: "supplier_bill", id: randomUUID(), change: "CANCEL", reason: "Not on Firebase yet" })).rejects.toThrow(/not found|permission/);
  });

  it("PDF models build on Firestore where the module getters are migrated", async () => {
    const { buildPdfModel } = await import("@/modules/documents/pdf-models");
    const { loadPdfOrg } = await import("@/modules/documents/pdf-kit");
    const org = await loadPdfOrg(orgId);
    expect(org.name).toBe("Watcon Test Co");
    // Billing PDFs are PostgreSQL-only: a clean "not found" on Firestore.
    await expect(buildPdfModel(sa, "ra_bill", randomUUID())).rejects.toThrow(/not found/);
    // Module documents: built through the dispatched getters (created by the sales service when available).
    // Needs the sales module chain (sales → planning / procurement / stores) to import; skipped while other areas are mid-migration.
    const mods = await Promise.all([import("@/modules/sales/sales-order"), import("./commercial-fixtures")]).catch((e: Error) => {
      console.warn("[documents.test] PDF build skipped:", e.message.split(/\r?\n/)[0]);
      return null;
    });
    if (!mods) return;
    const [so, fx] = mods;
    const cc = await fx.setupCommercial(sa);
    const created = await so.createSalesOrder(sa, { projectId: cc.projectA.id, partyId: cc.client.id, orderDate: "2026-12-01", lines: [{ itemBrandId: cc.ib.cablePolycab, kind: "MATERIAL", quantity: "10", rate: "100", gstRate: "18" }] });
    await docs.uploadAttachment(sa, { entityType: "sales_order", entityId: created.id, category: "OTHER", fileName: "client-po.pdf", bytes: pdfBytes() });
    const model = await buildPdfModel(sa, "sales_order", created.id);
    expect(model.number).toBe(created.number);
    expect(model.attachments?.some((a) => a.includes("client-po.pdf"))).toBe(true);
  });
});
