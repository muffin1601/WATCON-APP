import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { createPayment } from "@/modules/payables/payments";
import { noteAction } from "@/modules/payables/notes";
import { getRaBill, raBillAction } from "@/modules/sales/ra-bill";
import { createSalesOrder, salesOrderAction } from "@/modules/sales/sales-order";
import { clientAccount } from "@/modules/sales/client-account";
import { creditRequirement, recordClientCreditNote } from "@/modules/sales/credit-note-record";
import { recordInvoiceRecord } from "@/modules/sales/invoice-record";
import { generateSoRunningBill } from "@/modules/sales/so-running-bill";
import { issueMaterialToSite } from "@/modules/stores/site-issue";
import { PDF, commercialFixture, day, errorOf, key, receiveWithProof, type CFx } from "./commercial-helpers";

/** Batch 5 · running-bill advance display and credit notes recorded from the accounting software. */

let fx: CFx;
beforeEach(async () => {
  fx = await commercialFixture();
});

const v = async (m: "salesOrder" | "raBill" | "adjustmentNote", id: string) => (await (db[m] as unknown as { findUniqueOrThrow: (a: object) => Promise<{ version: number }> }).findUniqueOrThrow({ where: { id } })).version;
const doc = { fileName: "document.pdf", bytes: PDF };
const ac = () => fx.roles.ac.actor;

async function soWithDispatch(qty: string, withInstallation = false) {
  const so = await createSalesOrder(fx.roles.pm.actor, { projectId: fx.p1.id, partyId: fx.client.id, orderDate: day(-3), lines: [{ kind: "MATERIAL", itemBrandId: fx.ibUltra.id, quantity: qty, rate: "100", gstRate: "18" }, ...(withInstallation ? [{ kind: "INSTALLATION", description: "Installation", unit: "Job", quantity: "1", rate: "1000", gstRate: "18" }] : [])] });
  await salesOrderAction(fx.roles.pm.actor, so.id, "submit", { version: await v("salesOrder", so.id) });
  const c = await issueMaterialToSite(fx.roles.sk.actor, { projectId: fx.p1.id, fromLocationId: fx.warehouse.id, clientKey: key(), lines: [{ itemBrandId: fx.ibUltra.id, quantity: qty }] });
  return { so, challanId: c.id };
}
async function submitted(soId: string, isFinal = false) {
  const b = await generateSoRunningBill(fx.roles.pm.actor, { soId, isFinal });
  await raBillAction(fx.roles.pm.actor, b.id, "submit_review", { version: await v("raBill", b.id) });
  return b;
}
const record = (soId: string, input: Record<string, unknown>) => recordInvoiceRecord(ac(), { soId, invoiceDate: day(), idempotencyKey: key(), ...input }, doc);
const receipt = (soId: string, amount: string, allocations: { documentId: string; amount: string }[] = []) =>
  createPayment(ac(), { direction: "IN", partyId: fx.client.id, projectId: fx.p1.id, soId, paymentDate: day(), mode: "BANK_TRANSFER", amount, idempotencyKey: key(), allocations });

describe("running bill: advances and payments are shown once", () => {
  it("advance held → recorded invoice applies it → each rupee counted once; unpaid advance invoice is not money received", async () => {
    const { so } = await soWithDispatch("100"); // bill: 100 × 100 = 10,000 + 18% = 11,800
    const bill = await submitted(so.id);
    // Money received before any invoice: an advance on the order.
    await receipt(so.id, "3000");
    let a = (await getRaBill(ac(), bill.id)).advance!;
    expect(a).toMatchObject({ advanceReceived: "3000.00", advanceAdjusted: "0.00", remainingAdvance: "3000.00", otherPayments: "0.00", advanceInvoicedUnpaid: "0.00", claimsOutstanding: "11800.00", remainingClaim: "8800.00" });
    // Record the invoice for the bill: the held advance is set against it automatically (not new money).
    const inv = await record(so.id, { basis: "RUNNING_BILL", invoiceNumber: "A-1", taxable: "10000", cgst: "900", sgst: "900", total: "11800", raAllocations: [{ raBillId: bill.id, amount: "11800" }] });
    a = (await getRaBill(ac(), bill.id)).advance!;
    expect(a).toMatchObject({ advanceReceived: "3000.00", advanceAdjusted: "3000.00", remainingAdvance: "0.00", otherPayments: "0.00", claimsOutstanding: "8800.00", remainingClaim: "8800.00" });
    // A payment made directly against the invoice is an ordinary payment, not an advance.
    await receipt(so.id, "2000", [{ documentId: inv.id, amount: "2000" }]);
    a = (await getRaBill(ac(), bill.id)).advance!;
    expect(a).toMatchObject({ advanceReceived: "3000.00", otherPayments: "2000.00", claimsOutstanding: "6800.00", remainingClaim: "6800.00" });
  });

  it("an advance invoice that is still unpaid is NOT counted as received; paid advance + invoice adjustment is not deducted twice", async () => {
    const so0 = await createSalesOrder(fx.roles.pm.actor, { projectId: fx.p1.id, partyId: fx.client.id, orderDate: day(-3), lines: [{ kind: "MATERIAL", itemBrandId: fx.ibUltra.id, quantity: "100", rate: "100", gstRate: "18" }], milestones: [{ label: "Advance", basis: "PERCENT", value: "50", trigger: "ADVANCE" }, { label: "Rest", basis: "PERCENT", value: "50", trigger: "ON_DELIVERY" }] });
    await salesOrderAction(fx.roles.pm.actor, so0.id, "submit", { version: await v("salesOrder", so0.id) });
    const ms = await db.paymentMilestone.findFirstOrThrow({ where: { soId: so0.id, trigger: "ADVANCE" } });
    await issueMaterialToSite(fx.roles.sk.actor, { projectId: fx.p1.id, fromLocationId: fx.warehouse.id, clientKey: key(), lines: [{ itemBrandId: fx.ibUltra.id, quantity: "100" }] });
    const bill = await submitted(so0.id);
    const adv = await record(so0.id, { basis: "ADVANCE", milestoneId: ms.id, invoiceNumber: "ADV-1", taxable: "5000", cgst: "450", sgst: "450", total: "5900" });
    let a = (await getRaBill(ac(), bill.id)).advance!;
    expect(a).toMatchObject({ advanceReceived: "0.00", advanceInvoicedUnpaid: "5900.00", remainingAdvance: "0.00" }); // unpaid ≠ received
    await receipt(so0.id, "5900", [{ documentId: adv.id, amount: "5900" }]);
    a = (await getRaBill(ac(), bill.id)).advance!;
    expect(a).toMatchObject({ advanceReceived: "5900.00", advanceAdjusted: "0.00", remainingAdvance: "5900.00", advanceInvoicedUnpaid: "0.00" });
    // The material invoice adjusts the advance (as issued by the accounting software): adjusted once, remaining 0.
    await record(so0.id, { basis: "RUNNING_BILL", invoiceNumber: "M-1", taxable: "10000", cgst: "900", sgst: "900", otherAdjustments: "-5900", total: "5900", raAllocations: [{ raBillId: bill.id, amount: "11800" }] });
    a = (await getRaBill(ac(), bill.id)).advance!;
    expect(a).toMatchObject({ advanceReceived: "5900.00", advanceAdjusted: "5900.00", remainingAdvance: "0.00", claimsOutstanding: "5900.00", remainingClaim: "5900.00" });
  });
});

describe("final bill shortage: the credit note is made outside and recorded here", () => {
  async function finalBillWithShortage() {
    const { so, challanId } = await soWithDispatch("100", true);
    const ra1 = await submitted(so.id); // 100 dispatched = 11,800
    const line = await db.challanLine.findFirstOrThrow({ where: { challanId } });
    await receiveWithProof(fx.roles.se.actor, { clientKey: key(), challanId, receiptDate: day(), lines: [{ challanLineId: line.id, receivedQty: "100", damagedQty: "10" }] }); // 10 damaged after billing
    const final = await submitted(so.id, true); // installation 1,180; shortage 10 × 100 × 1.18 = 1,180
    const inv1 = await record(so.id, { basis: "RUNNING_BILL", invoiceNumber: "F-1", taxable: "10000", cgst: "900", sgst: "900", total: "11800", raAllocations: [{ raBillId: ra1.id, amount: "11800" }] });
    return { so, final, inv1 };
  }
  const note = (invoiceId: string, extra: Record<string, unknown>, d: typeof doc | null = doc) => recordClientCreditNote(ac(), { invoiceId, noteDate: day(), idempotencyKey: key(), ...extra }, d);

  it("shows the credit required, records the actual credit note once, updates the outstanding balance, prevents duplicates", async () => {
    const { final, inv1 } = await finalBillWithShortage();
    let req = (await creditRequirement(db, final.id))!;
    expect(req).toMatchObject({ required: "1180.00", recorded: "0.00", remaining: "1180.00" });
    // Needs the original document, a unique number, and never more than the shortage.
    expect((await errorOf(note(inv1.id, { raBillId: final.id, creditNoteNumber: "CN-1", taxable: "1000", taxAmount: "180" }, null))).message).toMatch(/Upload the original credit note/);
    expect((await errorOf(note(inv1.id, { raBillId: final.id, creditNoteNumber: "CN-1", taxable: "1100", taxAmount: "198" }))).message).toMatch(/Only ₹1,180.00 of credit is still required/);
    const before = await db.clientInvoice.findUniqueOrThrow({ where: { id: inv1.id } });
    const k = key();
    const cn = await recordClientCreditNote(ac(), { invoiceId: inv1.id, raBillId: final.id, creditNoteNumber: "CN-1", noteDate: day(), taxable: "1000", taxAmount: "180", idempotencyKey: k }, doc);
    expect((await recordClientCreditNote(ac(), { invoiceId: inv1.id, raBillId: final.id, creditNoteNumber: "CN-1", noteDate: day(), taxable: "1000", taxAmount: "180", idempotencyKey: k }, doc)).id).toBe(cn.id); // double tap = one note
    const after = await db.clientInvoice.findUniqueOrThrow({ where: { id: inv1.id } });
    expect(after.adjustedAmount.toString()).toBe("1180"); // outstanding 11,800 → 10,620
    expect(before.adjustedAmount.toString()).toBe("0");
    expect(await db.attachment.count({ where: { entityType: "adjustment_note", entityId: cn.id, category: "CREDIT_NOTE_FILE" } })).toBe(1);
    req = (await creditRequirement(db, final.id))!;
    expect(req).toMatchObject({ recorded: "1180.00", remaining: "0.00" });
    // The same credit cannot be recorded again: same number, or another note for the same shortage.
    expect((await errorOf(note(inv1.id, { raBillId: final.id, creditNoteNumber: "cn-1", taxable: "10", taxAmount: "0" }))).message).toMatch(/already recorded/);
    expect((await errorOf(note(inv1.id, { raBillId: final.id, creditNoteNumber: "CN-2", taxable: "1000", taxAmount: "180" }))).message).toMatch(/adjust the shortage twice/);
    // The account summary reduces what the client owes by the credit note (contract − paid − credit notes).
    const acct = await clientAccount(ac(), { projectId: fx.p1.id, soId: after.soId! });
    expect(acct.creditNotes).toBe("1180.00");
    // Only the Super Admin cancels an applied credit note; the invoice balance and the requirement come back.
    expect((await errorOf(noteAction(fx.actors.admin, cn.id, "cancel", { version: await v("adjustmentNote", cn.id), note: "wrong" }))).message).toMatch(/Only the Super Admin/);
    await noteAction(fx.actors.superAdmin, cn.id, "cancel", { version: await v("adjustmentNote", cn.id), note: "Entered against the wrong order" });
    expect((await db.clientInvoice.findUniqueOrThrow({ where: { id: inv1.id } })).adjustedAmount.toString()).toBe("0");
    expect((await creditRequirement(db, final.id))!.remaining).toBe("1180.00");
  });

  it("a credit note cannot exceed what is outstanding on the invoice, and WATCON never creates one itself", async () => {
    const { final, inv1 } = await finalBillWithShortage();
    expect((await errorOf(note(inv1.id, { creditNoteNumber: "BIG-1", taxable: "20000", taxAmount: "3600" }))).message).toMatch(/more than the .* still outstanding/);
    expect((await errorOf(recordClientCreditNote(fx.roles.pu.actor, { invoiceId: inv1.id, creditNoteNumber: "X", noteDate: day(), taxable: "10", taxAmount: "0", idempotencyKey: key() }, doc))).message).toMatch(/permission/);
    // The final bill no longer auto-raises a credit note: no note exists until one is recorded.
    expect(await db.adjustmentNote.count({ where: { organizationId: fx.org.id } })).toBe(0);
    expect(final.id).toBeTruthy();
  });
});
