import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators, pdfBytes } from "./helpers";
import { freshInstall, memberSession, signIn } from "./fixtures";
import { seedConfirmedSo, setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Batch 4 / WP-C — external Tally invoice and credit-note RECORDS on Firestore (emulator only). WATCON never generates an
 * invoice: employees record the Tally number, FY, amounts and the original document. Records are references — they never
 * mark anything paid.
 */
describe.skipIf(!hasEmulators)("Tally invoice & credit-note records (emulator)", async () => {
  const rec = await import("@/modules/sales/invoice-record");
  const credit = await import("@/modules/sales/credit-note-record");
  const bills = await import("@/modules/sales/ra-bill");
  const so_ = await import("@/modules/sales/so-running-bill");
  const quick = await import("@/modules/sales/quick-bill");
  const payments = await import("@/modules/payables/payments");
  const account = await import("@/modules/sales/client-account");
  const { adminDb } = await import("@/lib/firebase/admin");
  const { enc } = await import("@/lib/firebase/numbers");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let orgId: string;
  let c: Commercial;
  let soId: string;
  let ra1 = "";
  let ra2 = "";
  const advMs = randomUUID();
  const midMs = randomUUID();
  const doc = { fileName: "inv.pdf", bytes: pdfBytes("tally") };
  const key = () => `key-${randomUUID()}`;

  /** A running-bill invoice of exactly the given gross (CGST+SGST). */
  const inv = (over: Record<string, unknown> = {}) => ({
    soId,
    basis: "OTHER",
    invoiceNumber: "TI/001",
    invoiceDate: "2026-12-02",
    taxable: "1000",
    cgst: "90",
    sgst: "90",
    igst: "0",
    otherAdjustments: "0",
    total: "1180",
    reconciliationNote: "Manual Tally invoice outside the schedule",
    idempotencyKey: key(),
    ...over,
  });
  const record = (over: Record<string, unknown> = {}, d: typeof doc | null = doc, actor: Actor = sa) => rec.recordInvoiceRecord(actor, inv(over), d);
  const liveCount = async () => (await adminDb().collection(`orgs/${orgId}/invoiceRecords`).get()).docs.filter((d) => d.get("status") !== "CANCELLED").length;

  async function deliver(qty: string) {
    const r = adminDb().doc(`orgs/${orgId}/salesOrders/${soId}`);
    const lines = ((await r.get()).get("lines") as Record<string, unknown>[]).map((l, i) => (i === 0 ? { ...l, deliveredQty: enc.qty(qty) } : l));
    await r.update({ lines });
  }
  async function certifiedBill(deliveredTotal: string) {
    await deliver(deliveredTotal);
    const g = await so_.generateSoRunningBill(sa, { soId });
    const b = (await bills.getRaBill(sa, g.id)).bill;
    await bills.raBillAction(sa, g.id, "submit_review", { version: b.version });
    await quick.acceptRaBill(sa, g.id, {});
    return g.id;
  }

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    c = await setupCommercial(sa);
    const seeded = await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, number: "SO/TEST/0001", lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "100", rate: "100" }, { itemBrandId: c.ib.pipeFinolex, quantity: "50", rate: "200" }] });
    soId = seeded.id;
    // 20,000 + 18% = 23,600, with an editable 50 / 50 schedule.
    await adminDb().doc(`orgs/${orgId}/salesOrders/${soId}`).update({
      taxable: enc.money("20000"), taxAmount: enc.money("3600"), total: enc.money("23600"),
      milestones: [
        { id: advMs, label: "Advance 50%", trigger: "ADVANCE", sortOrder: 1, amount: enc.money("11800") },
        { id: midMs, label: "On delivery 50%", trigger: "ON_DELIVERY", sortOrder: 2, amount: enc.money("11800") },
      ],
    });
    ra1 = await certifiedBill("40"); // 4,000 + 720 = 4,720
    ra2 = await certifiedBill("70"); // 3,000 + 540 = 3,540
  });

  it("original document, FY derived from the date, exact total and tax exclusivity are enforced", async () => {
    await expect(record({}, null)).rejects.toThrow(/Upload the original invoice/);
    await expect(record({ total: "1181" })).rejects.toThrow(/add up|= ₹/i);
    await expect(record({ taxable: "1000", cgst: "0", sgst: "0", igst: "180", total: "1180" , })).resolves.toBeTruthy();
    await expect(record({ invoiceNumber: "TI/002", cgst: "90", sgst: "90", igst: "180", total: "1360" })).rejects.toThrow(/either CGST \+ SGST/);
    // The FY follows the invoice date; a mismatching FY label is refused.
    await expect(record({ invoiceNumber: "TI/003", financialYear: "2025-26" })).rejects.toThrow(/belongs to financial year 2026-27/);
    // Other adjustments (round-off / advance adjusted) are part of the exact total.
    const ok = await record({ invoiceNumber: "TI/004", otherAdjustments: "-80", total: "1100" });
    const d = (await adminDb().doc(`orgs/${orgId}/invoiceRecords/${ok.id}`).get()).data()!;
    expect(d).toMatchObject({ financialYear: "2026-27", status: "ISSUED" });
    // Evidence is stored and locked with the record.
    const files = await adminDb().collection(`orgs/${orgId}/attachments`).where("entityId", "==", ok.id).get();
    expect(files.size).toBe(1);
    expect(files.docs[0]!.get("locked")).toBe(true);
  });

  it("duplicate numbers: refused per company + FY (any case / spacing, also concurrently), allowed in another FY, released on cancel; repeat submit is idempotent", async () => {
    const first = await record({ invoiceNumber: "TI/DUP" });
    await expect(record({ invoiceNumber: " ti/dup " })).rejects.toThrow(/already recorded/i);
    const race = await Promise.allSettled([record({ invoiceNumber: "TI/RACE" }), record({ invoiceNumber: "ti/race" })]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    // Same number, next financial year → fine.
    await expect(record({ invoiceNumber: "TI/DUP", invoiceDate: "2027-04-02" })).resolves.toBeTruthy();
    // Idempotent: the same key returns the same record and writes one.
    const k = key();
    const before = await liveCount();
    const a = await record({ invoiceNumber: "TI/IDEM", idempotencyKey: k });
    const b = await record({ invoiceNumber: "TI/IDEM", idempotencyKey: k });
    expect(b.id).toBe(a.id);
    expect(await liveCount()).toBe(before + 1);
    // Cancel is Super Admin only, needs a reason, and frees the number.
    const accounts = await memberSession(sa, "ACCOUNTS");
    const version = (await adminDb().doc(`orgs/${orgId}/invoiceRecords/${first.id}`).get()).get("version") as number;
    await expect(rec.cancelInvoiceRecord(accounts.user, first.id, version, "wrong")).rejects.toThrow(/Super Admin/);
    await expect(rec.cancelInvoiceRecord(sa, first.id, version, " ")).rejects.toThrow(/reason/i);
    await rec.cancelInvoiceRecord(sa, first.id, version, "Entered wrongly");
    await expect(record({ invoiceNumber: "TI/DUP" })).resolves.toBeTruthy();
  });

  it("running bills: partial and multi-bill allocation; per-bill ceiling across invoices; draft / cancelled bills refused", async () => {
    // Allocation above the invoice's own value is refused; a short allocation is a discrepancy needing a note.
    await expect(record({ basis: "RUNNING_BILL", invoiceNumber: "TI/OVER", raAllocations: [{ raBillId: ra2, amount: "1000" }], taxable: "500", cgst: "0", sgst: "0", total: "500" })).rejects.toThrow(/more than the invoice/i);
    await expect(record({ basis: "RUNNING_BILL", invoiceNumber: "TI/SHORT", raAllocations: [{ raBillId: ra2, amount: "500" }], taxable: "1000", cgst: "0", sgst: "0", total: "1000", reconciliationNote: undefined })).rejects.toThrow(/Explain the difference/i);
    // One Tally invoice (₹5,900 gross) covers all of RA-1 (4,720) and part of RA-2 (1,180).
    const a = await record({ basis: "RUNNING_BILL", invoiceNumber: "TI/RA1", taxable: "5000", cgst: "450", sgst: "450", total: "5900", raAllocations: [{ raBillId: ra1, amount: "4720" }, { raBillId: ra2, amount: "1180" }], reconciliationNote: undefined });
    expect(a.discrepancy).toBe("0.00");
    // The rest of RA-2 is 2,360 — more is refused, the exact rest works.
    await expect(record({ basis: "RUNNING_BILL", invoiceNumber: "TI/RA2", taxable: "2500", cgst: "225", sgst: "225", total: "2950", raAllocations: [{ raBillId: ra2, amount: "2950" }] })).rejects.toThrow(/only .*2,360/);
    await expect(record({ basis: "RUNNING_BILL", invoiceNumber: "TI/RA2", taxable: "2000", cgst: "180", sgst: "180", total: "2360", raAllocations: [{ raBillId: ra2, amount: "2360" }] })).resolves.toBeTruthy();
    // RA-1 is fully covered now.
    await expect(record({ basis: "RUNNING_BILL", invoiceNumber: "TI/RA3", raAllocations: [{ raBillId: ra1, amount: "100" }], taxable: "100", cgst: "0", sgst: "0", total: "100" })).rejects.toThrow(/only .*0\.00/);
    // A draft bill (unsubmitted) cannot be invoiced.
    await deliver("90");
    const draft = await so_.generateSoRunningBill(sa, { soId });
    await expect(record({ basis: "RUNNING_BILL", invoiceNumber: "TI/DRAFT", raAllocations: [{ raBillId: draft.id, amount: "100" }], taxable: "100", cgst: "0", sgst: "0", total: "100" })).rejects.toThrow(/not submitted/i);
  });

  it("discrepancy needs a reconciliation note from a user who may reconcile (invoice.approve)", async () => {
    await expect(record({ basis: "OTHER", invoiceNumber: "TI/D1", reconciliationNote: undefined })).rejects.toThrow(/Explain the difference|reconciliation/i);
    const user = await memberSession(sa, "USER");
    await expect(record({ invoiceNumber: "TI/D2" }, doc, user.user)).rejects.toThrow(/permission/i);
    const viewer = await memberSession(sa, "ACCOUNTS");
    const ok = await record({ invoiceNumber: "TI/D3", basis: "OTHER" }, doc, viewer.user);
    expect(ok.discrepancy).toBe("1180.00");
  });

  it("advance / milestone: schedule is honoured; the order value is a ceiling over all live records", async () => {
    await expect(record({ basis: "ADVANCE", invoiceNumber: "TI/A0", milestoneId: midMs, total: "1180", reconciliationNote: undefined })).rejects.toThrow(/not an advance/i);
    await expect(record({ basis: "ADVANCE", invoiceNumber: "TI/A1", milestoneId: advMs, taxable: "10000", cgst: "900", sgst: "900", total: "11800", reconciliationNote: undefined })).resolves.toBeTruthy();
    await expect(record({ basis: "ADVANCE", invoiceNumber: "TI/A2", milestoneId: advMs, total: "1180", reconciliationNote: undefined })).rejects.toThrow(/at most/i);
    await expect(record({ basis: "MILESTONE", invoiceNumber: "TI/M1", milestoneId: midMs, taxable: "10000", cgst: "900", sgst: "900", total: "11800", reconciliationNote: undefined })).resolves.toBeTruthy();
    // 23,600 invoiced = the order value: nothing more can be recorded.
    await expect(record({ invoiceNumber: "TI/OTHER" })).rejects.toThrow(/only .*0\.00 can still be invoiced/i);
  });

  it("an advance record with no receipt is shown as invoiced-not-received and never counted as money; a receipt turns it into received", async () => {
    await record({ basis: "ADVANCE", invoiceNumber: "TI/ADV", milestoneId: advMs, taxable: "10000", cgst: "900", sgst: "900", total: "11800", reconciliationNote: undefined });
    let t = await rec.tallySummary(orgId, { soId });
    expect(t).toMatchObject({ invoiced: "11800.00", advanceInvoiced: "11800.00", advanceNotReceived: "11800.00" });
    let acc = await account.clientAccount(sa, { projectId: c.projectA.id });
    expect(acc.paymentReceived).toBe("0.00");
    expect(acc.outstandingBilled).toBe("8260.00"); // RA-1 + RA-2 untouched by the invoice record
    await payments.createPayment(sa, { direction: "IN", partyId: c.client.id, projectId: c.projectA.id, soId, paymentDate: "2026-12-04", mode: "BANK_TRANSFER", amount: "11800", tdsAmount: "0", idempotencyKey: key(), allocations: [] });
    t = await rec.tallySummary(orgId, { soId });
    expect(t.advanceNotReceived).toBe("0.00");
    acc = await account.clientAccount(sa, { projectId: c.projectA.id });
    expect(acc.paymentReceived).toBe("11800.00");
    // Cancelling the record changes no money.
    const id = (await adminDb().collection(`orgs/${orgId}/invoiceRecords`).get()).docs[0]!;
    await rec.cancelInvoiceRecord(sa, id.id, id.get("version"), "test");
    expect((await account.clientAccount(sa, { projectId: c.projectA.id })).paymentReceived).toBe("11800.00");
  });

  it("cancelling reverses allocations (kept, not deleted) and frees the bill amount", async () => {
    const a = await record({ basis: "RUNNING_BILL", invoiceNumber: "TI/C1", taxable: "4000", cgst: "360", sgst: "360", total: "4720", raAllocations: [{ raBillId: ra1, amount: "4720" }], reconciliationNote: undefined });
    await rec.cancelInvoiceRecord(sa, a.id, 1, "Wrong bill");
    const d = (await adminDb().doc(`orgs/${orgId}/invoiceRecords/${a.id}`).get()).data()!;
    expect(d.status).toBe("CANCELLED");
    expect((d.raAllocations as { reversedAt?: unknown }[])[0]!.reversedAt).toBeTruthy();
    await expect(record({ basis: "RUNNING_BILL", invoiceNumber: "TI/C2", taxable: "4000", cgst: "360", sgst: "360", total: "4720", raAllocations: [{ raBillId: ra1, amount: "4720" }], reconciliationNote: undefined })).resolves.toBeTruthy();
  });

  it("credit notes: mandatory document, number unique per company + FY, never above the invoice balance; cancel is Super Admin only", async () => {
    const i = await record({ basis: "RUNNING_BILL", invoiceNumber: "TI/CN", taxable: "4000", cgst: "360", sgst: "360", total: "4720", raAllocations: [{ raBillId: ra1, amount: "4720" }], reconciliationNote: undefined });
    const cn = (over: Record<string, unknown> = {}, d: typeof doc | null = doc) => credit.recordClientCreditNote(sa, { invoiceId: i.id, creditNoteNumber: "CN-1", noteDate: "2026-12-10", taxable: "1000", taxAmount: "180", reason: "Short supply", idempotencyKey: key(), ...over }, d);
    await expect(cn({}, null)).rejects.toThrow(/Upload the original credit note/);
    const first = await cn();
    await expect(cn({ creditNoteNumber: "cn-1" })).rejects.toThrow(/already recorded/i);
    await expect(cn({ creditNoteNumber: "CN-1", noteDate: "2027-05-01" })).resolves.toBeTruthy(); // next FY, same number
    await expect(cn({ creditNoteNumber: "CN-BIG", taxable: "5000", taxAmount: "0" })).rejects.toThrow(/still open on invoice/i);
    const accounts = await memberSession(sa, "ACCOUNTS");
    await expect(credit.cancelClientCreditNote(accounts.user, first.id, 1, "x")).rejects.toThrow(/Super Admin/);
    // An invoice with credit notes cannot be cancelled until they are.
    await expect(rec.cancelInvoiceRecord(sa, i.id, 1, "x")).rejects.toThrow(/Credit notes are recorded/);
    await credit.cancelClientCreditNote(sa, first.id, 1, "Cancelled in Tally");
    await expect(cn({ creditNoteNumber: "CN-1" })).resolves.toBeTruthy(); // guard released
  });
});
