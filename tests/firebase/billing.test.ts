import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators } from "./helpers";
import { freshInstall, signIn } from "./fixtures";
import { seedConfirmedSo, setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Batch 4 / WP-A — client billing on Firestore (emulator only): cumulative running bills from dispatched material,
 * ceilings, never billing a quantity twice, unpaid earlier bills staying visible, client money settling bills
 * oldest-first (partial / full / advance), Tally invoice records never counted as money, cancellation re-settling,
 * concurrent bill generation.
 */
describe.skipIf(!hasEmulators)("Firestore client billing (emulator)", async () => {
  const bills = await import("@/modules/sales/ra-bill");
  const so_ = await import("@/modules/sales/so-running-bill");
  const quick = await import("@/modules/sales/quick-bill");
  const account = await import("@/modules/sales/client-account");
  const payments = await import("@/modules/payables/payments");
  const { adminDb } = await import("@/lib/firebase/admin");
  const { enc } = await import("@/lib/firebase/numbers");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let orgId: string;
  let c: Commercial;
  let soId: string;
  let soLines: { id: string; itemBrandId: string }[];

  /** What Batch 3's delivery refresh maintains: delivered quantity per SO line (dispatched challan material). */
  async function deliver(qtys: Record<number, string>) {
    const ref = adminDb().doc(`orgs/${orgId}/salesOrders/${soId}`);
    const snap = await ref.get();
    const lines = (snap.get("lines") as Record<string, unknown>[]).map((l, i) => (qtys[i] !== undefined ? { ...l, deliveredQty: enc.qty(qtys[i]) } : l));
    await ref.update({ lines });
  }
  const gen = (extra: Record<string, unknown> = {}) => so_.generateSoRunningBill(sa, { soId, ...extra });
  const bill = async (id: string) => (await bills.getRaBill(sa, id)).bill;
  const submitAndAccept = async (id: string) => {
    await bills.raBillAction(sa, id, "submit_review", { version: (await bill(id)).version });
    await quick.acceptRaBill(sa, id, {});
  };
  const receive = (amount: string, withSo = true) =>
    payments.createPayment(sa, { direction: "IN", partyId: c.client.id, projectId: c.projectA.id, soId: withSo ? soId : null, paymentDate: "2026-12-04", mode: "BANK_TRANSFER", reference: "UTR1", amount, tdsAmount: "0", idempotencyKey: `rcpt-${randomUUID()}`, allocations: [] });

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    c = await setupCommercial(sa);
    const seeded = await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, number: "SO/TEST/0001", lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "100", rate: "100" }, { itemBrandId: c.ib.pipeFinolex, quantity: "50", rate: "200" }] });
    soId = seeded.id;
    soLines = seeded.lines;
    // 100×100 + 50×200 = 20,000 + 18% GST.
    await adminDb().doc(`orgs/${orgId}/salesOrders/${soId}`).update({ taxable: enc.money("20000"), taxAmount: enc.money("3600"), total: enc.money("23600") });
  });

  it("cumulative bills: dispatched material only, never billed twice, earlier unpaid bills stay visible", async () => {
    // Nothing dispatched yet → nothing to bill.
    await expect(gen()).rejects.toThrow(/Nothing new to bill/);
    await deliver({ 0: "40" });
    const first = await gen();
    expect(first.consolidated).toBe(false);
    let b = await bill(first.id);
    expect(b).toMatchObject({ raNumber: 1, status: "DRAFT", claimedAmount: "4000.00", gstAmount: "720.00", netPayable: "4720.00" });
    expect(b.number).toMatch(/^RAB\//);
    // Generating again before submit refreshes the same draft (one draft per order).
    await deliver({ 0: "45" });
    const again = await gen();
    expect(again).toMatchObject({ id: first.id, consolidated: true });
    expect((await bill(first.id)).claimedAmount).toBe("4500.00");
    await deliver({ 0: "40" }); // (dispatch figure back to 40 → 45 can't be billed)
    expect((await gen()).id).toBe(first.id);
    await submitAndAccept(first.id);
    expect((await bill(first.id)).status).toBe("CLIENT_CERTIFIED");

    // 30 more metres dispatched; RA-1 stays unpaid.
    await deliver({ 0: "70" });
    const second = await gen();
    b = await bill(second.id);
    expect(b.raNumber).toBe(2);
    const cable = b.lines.find((l) => l.soLineId === soLines[0]!.id)!;
    expect(cable).toMatchObject({ prevCertifiedQty: "40", claimedQty: "30", cumulativeQty: "70", claimedAmount: "3000.00" });
    // Previous unpaid challan material remains visible in the cumulative statement.
    expect(b.statement).toMatchObject({ previousValue: "4000.00", previousBilled: "4720.00", previousOutstanding: "4720.00", receivedToDate: "0.00", cumulativeValue: "7000.00" });
    expect(b.statement.totalPayable).toBe("8260.00");
    expect(b.previousBills.map((p) => ({ n: p.raNumber, out: p.outstanding }))).toEqual([{ n: 1, out: "4720.00" }]);
    // Ceiling: the preview shows what is billable; claiming more than dispatched − billed is refused.
    await expect(gen({ lines: [{ soLineId: soLines[0]!.id, claimedQty: "31" }] })).rejects.toThrow(/only 30/);
    await expect(gen({ lines: [{ soLineId: soLines[1]!.id, claimedQty: "1" }] })).rejects.toThrow(/only 0/);
    const preview = await so_.soRunningBillPreview(sa, soId);
    expect(preview.lines.find((l) => l.soLineId === soLines[0]!.id)).toMatchObject({ billed: "40", billable: "30", delivered: "70" });
    // Draft bills do not count as claims on the account; submitted ones do — each bill's own value only.
    expect((await account.clientAccount(sa, { projectId: c.projectA.id, soId })).runningBillTotal).toBe("4720.00");
  });

  it("client money settles bills oldest first: partial, full, then advance on the next certified bill", async () => {
    await deliver({ 0: "40" });
    const a = await gen();
    await submitAndAccept(a.id);
    await deliver({ 0: "70" });
    const b2 = await gen();
    await bills.raBillAction(sa, b2.id, "submit_review", { version: (await bill(b2.id)).version });
    // RA-2 submitted, not certified yet.
    await receive("3000");
    expect((await bills.getRaBill(sa, a.id)).payments).toMatchObject({ paid: "3000.00", outstanding: "1720.00" });
    expect((await bill(a.id)).status).toBe("PARTIALLY_PAID");
    await receive("10000");
    expect((await bill(a.id)).status).toBe("PAID");
    // The rest (8,280) is the client's advance until RA-2 is certified; certifying applies it automatically.
    let acc = await account.clientAccount(sa, { projectId: c.projectA.id, soId });
    expect(acc).toMatchObject({ received: "4720.00", clientAdvances: "8280.00", paymentReceived: "13000.00", outstandingBilled: "0.00" });
    await quick.acceptRaBill(sa, b2.id, {});
    expect((await bill(b2.id)).status).toBe("PAID");
    acc = await account.clientAccount(sa, { projectId: c.projectA.id, soId });
    expect(acc).toMatchObject({
      contractValue: "23600.00",
      runningBillTotal: "8260.00",
      received: "8260.00",
      clientAdvances: "4740.00",
      paymentReceived: "13000.00",
      outstandingBilled: "0.00",
      unbilled: "15340.00",
      remainingContract: "10600.00",
      dispatchedValue: "8260.00",
    });
    // Applying advance is not new money: payments received never exceed what the client actually paid.
    expect(acc.paymentReceived).toBe("13000.00");
  });

  it("a receipt marked as an advance is recovered as a % of each bill, never paying bills twice", async () => {
    await payments.createPayment(sa, { direction: "IN", partyId: c.client.id, projectId: c.projectA.id, soId, paymentDate: "2026-12-04", mode: "BANK_TRANSFER", reference: "ADV1", amount: "5000", tdsAmount: "0", isAdvance: true, idempotencyKey: `rcpt-${randomUUID()}`, allocations: [] });
    expect((await so_.soRunningBillPreview(sa, soId)).statement).toMatchObject({ advanceAvailable: "5000.00", advanceRecoveryPct: null });
    await deliver({ 0: "40" });
    const a = await gen({ advanceRecoveryPct: "10" });
    // 4,000 + 18% GST − 10% of 4,000 recovered.
    expect(await bill(a.id)).toMatchObject({ claimedAmount: "4000.00", advanceRecovery: "400.00", advanceRecoveryPct: "10.00", netPayable: "4320.00" });
    await submitAndAccept(a.id);
    // The advance does not pay the bill: it was recovered on it instead.
    expect((await bill(a.id)).status).toBe("CLIENT_CERTIFIED");
    let preview = await so_.soRunningBillPreview(sa, soId);
    expect(preview.statement).toMatchObject({ advanceAvailable: "4600.00", advanceRecoveryPct: "10.00" });
    // Ordinary money pays the bill's net (after recovery).
    await receive("4320");
    expect((await bill(a.id)).status).toBe("PAID");
    // Next bill: % is re-applied; a % above what is left is capped.
    await deliver({ 0: "70" });
    const b2 = await gen({ advanceRecoveryPct: "10" });
    expect((await bill(b2.id)).advanceRecovery).toBe("300.00");
    await submitAndAccept(b2.id);
    preview = await so_.soRunningBillPreview(sa, soId);
    expect(preview.statement.advanceAvailable).toBe("4300.00");
    // The final bill recovers the rest (capped at the bill's own value).
    await deliver({ 0: "100", 1: "50" });
    const fin = await gen({ isFinal: true });
    expect((await bill(fin.id)).advanceRecovery).toBe("4300.00");
  });

  it("advance-only schedule (30% + 20% on drawings): running bills take back 50% and the advance stays counted as received", async () => {
    const billing = await import("@/modules/sales/milestone-billing");
    await billing.setSoMilestones(sa, soId, { milestones: [{ label: "Advance with order", basis: "PERCENT", value: "30", trigger: "ADVANCE" }, { label: "On approval of drawings", basis: "PERCENT", value: "20", trigger: "ON_DRAWINGS" }] });
    const adv = (amount: string, ref: string) => payments.createPayment(sa, { direction: "IN", partyId: c.client.id, projectId: c.projectA.id, soId, paymentDate: "2026-12-04", mode: "BANK_TRANSFER", reference: ref, amount, tdsAmount: "0", isAdvance: true, idempotencyKey: `rcpt-${randomUUID()}`, allocations: [] });
    await adv("7080", "ADV30");
    await adv("4720", "ADV20");
    // First running bill defaults to the schedule's advance share: 30% + 20% = 50%.
    expect((await so_.soRunningBillPreview(sa, soId)).statement).toMatchObject({ advanceAvailable: "11800.00", advanceRecoveryPct: "50.00" });
    await deliver({ 0: "40" });
    const a = await gen({ advanceRecoveryPct: "50" });
    // 4,000 + 18% GST − 50% of 4,000 taken back from the advance.
    expect(await bill(a.id)).toMatchObject({ advanceRecovery: "2000.00", netPayable: "2720.00" });
    await submitAndAccept(a.id);
    const s = await billing.getSoBilling(sa, soId);
    // All 11,800 the client paid still counts: 2,000 taken back on RA-1 + 9,800 advance left.
    expect(s.received).toBe("11800.00");
    expect(s.milestones.map((m) => m.state)).toEqual(["PAID", "PAID"]);
    expect((await account.clientAccount(sa, { projectId: c.projectA.id, soId })).paymentReceived).toBe("11800.00");
  });

  it("Tally invoice records are references only: an unpaid advance invoice is never money received", async () => {
    const rec = (kind: string, total: string, number: string, status = "ISSUED") =>
      adminDb().doc(`orgs/${orgId}/invoiceRecords/${randomUUID()}`).set({ organizationId: orgId, number, financialYear: "2026-27", soId, projectId: c.projectA.id, partyId: c.client.id, kind, status, total: enc.money(total), taxable: enc.money(total), createdAt: new Date() });
    await rec("ADVANCE", "11800", "WAT/ADV/1");
    await rec("MATERIAL", "4720", "WAT/101");
    await rec("MATERIAL", "999", "WAT/CANCELLED", "CANCELLED");
    let acc = await account.clientAccount(sa, { projectId: c.projectA.id, soId });
    expect(acc).toMatchObject({ tallyInvoiceValue: "16520.00", paymentReceived: "0.00", clientAdvances: "0.00", advanceInvoicedNotReceived: "11800.00", outstandingInvoiceAmount: "16520.00", unbilledByInvoice: "7080.00", remainingContract: "23600.00" });
    await receive("5000");
    acc = await account.clientAccount(sa, { projectId: c.projectA.id, soId });
    expect(acc).toMatchObject({ paymentReceived: "5000.00", clientAdvances: "5000.00", advanceInvoicedNotReceived: "6800.00", outstandingInvoiceAmount: "11520.00" });
  });

  it("cancelling an unpaid certified bill (Super Admin) frees its quantity and re-settles the rest; a paid bill cannot be cancelled", async () => {
    await deliver({ 0: "40" });
    const a = await gen();
    await submitAndAccept(a.id);
    await deliver({ 0: "70" });
    const b2 = await gen();
    await submitAndAccept(b2.id);
    await expect(bills.raBillAction(sa, a.id, "cancel", { version: (await bill(a.id)).version })).rejects.toThrow(/reason/i);
    await bills.raBillAction(sa, a.id, "cancel", { version: (await bill(a.id)).version, note: "Raised in error" });
    expect((await bill(a.id)).status).toBe("CANCELLED");
    // RA-1's quantity is billable again; only RA-2 (3,540) is a receivable now.
    expect((await so_.soRunningBillPreview(sa, soId)).lines.find((l) => l.soLineId === soLines[0]!.id)).toMatchObject({ billed: "30", billable: "40" });
    await receive("5000");
    expect((await bill(b2.id)).status).toBe("PAID");
    const acc = await account.clientAccount(sa, { projectId: c.projectA.id, soId });
    expect(acc).toMatchObject({ received: "3540.00", clientAdvances: "1460.00", runningBillTotal: "3540.00", paymentReceived: "5000.00" });
    // A bill that money has settled cannot be cancelled.
    await expect(bills.raBillAction(sa, b2.id, "cancel", { version: (await bill(b2.id)).version, note: "x" })).rejects.toThrow(/changed by someone else|no longer/);
  });

  it("concurrent generation: one draft, consecutive bill numbers, no over-billing", async () => {
    await deliver({ 0: "40" });
    const [x, y] = await Promise.all([gen(), gen()]);
    expect(x.id).toBe(y.id); // one draft per order
    await submitAndAccept(x.id);
    await deliver({ 0: "100", 1: "10" });
    const [p, q] = await Promise.all([gen(), gen()]);
    expect(p.id).toBe(q.id);
    const list = await bills.listRaBills(sa, { projectId: c.projectA.id });
    expect(list.total).toBe(2);
    expect(list.rows.map((r) => r.raNumber).sort()).toEqual([1, 2]);
    const total = (await bill(p.id)).lines.reduce((s, l) => s + Number(l.claimedQty), 0) + (await bill(x.id)).lines.reduce((s, l) => s + Number(l.claimedQty), 0);
    expect(total).toBe(100 + 10);
    // Dispatched 100 of 100: a third bill (after the second is certified) has nothing left for that line.
    await submitAndAccept(p.id);
    await expect(gen()).rejects.toThrow(/Nothing new to bill/);
  });

  it("list, access and PDF model read from Firestore", async () => {
    await deliver({ 0: "10" });
    const a = await gen();
    const list = await bills.listRaBills(sa, { q: "SO/TEST", status: "DRAFT" });
    expect(list.rows[0]).toMatchObject({ id: a.id, contract: { number: "SO/TEST/0001" } });
    expect(list.byStatus.DRAFT?.count).toBe(1);
    expect(await bills.raBillAccess(sa, a.id)).toMatchObject({ projectId: c.projectA.id, locked: false });
    const { raBillPdf } = await import("@/modules/sales/pdf");
    const pdf = await raBillPdf(sa, a.id);
    expect(pdf.number).toBe((await bill(a.id)).number);
    expect(pdf.rows.length).toBeGreaterThan(0);
  });
});
