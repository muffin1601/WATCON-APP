import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators } from "./helpers";
import { freshInstall, signIn } from "./fixtures";
import { seedConfirmedSo, setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Batch 4 (WP-B) — supplier bills, supplier payments / advances, client receipts and supplier notes on Firestore
 * (emulator only), through the public services. Exact money, atomic posting, duplicate / over-payment guards,
 * idempotency and concurrency. POs / certified running bills are seeded straight in the stored document shape.
 */
describe.skipIf(!hasEmulators)("Firestore payables (emulator)", async () => {
  const { adminDb } = await import("@/lib/firebase/admin");
  const { enc, dec } = await import("@/lib/firebase/numbers");
  const { nowTs } = await import("@/lib/firebase/store");
  const bills = await import("@/modules/payables/bills");
  const payments = await import("@/modules/payables/payments");
  const notes = await import("@/modules/payables/notes");
  const po = await import("@/modules/procurement/po");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let orgId: string;
  let c: Commercial;
  const key = () => `key-${randomUUID()}`;

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    c = await setupCommercial(sa);
  });

  /** Approved PO in the stored shape: 100 units @ ₹100 + 18% GST = ₹11,800, all received & accepted. */
  async function seedPo(projectId: string | null, opts: { purpose?: string; qty?: string } = {}) {
    const id = randomUUID();
    const lineId = randomUUID();
    const qty = opts.qty ?? "100";
    const taxable = Number(qty) * 100;
    const total = taxable * 1.18;
    await adminDb().doc(`orgs/${orgId}/purchaseOrders/${id}`).set({
      organizationId: orgId, number: `PO/TEST/${id.slice(0, 4)}`, revision: 0, status: "APPROVED", projectId, partyId: c.supplier.id, purpose: opts.purpose ?? (projectId ? "PROJECT" : "WAREHOUSE"), orderDate: "2026-12-01", expectedDate: null, taxMode: "INTRA",
      taxable: enc.money(String(taxable)), total: enc.money(total.toFixed(2)), charges: 0, chargesGstRate: 0, version: 1, createdById: sa.id, createdAt: nowTs(), updatedAt: nowTs(),
      lines: [{ id: lineId, lineNo: 1, itemBrandId: c.ib.cablePolycab, itemId: c.items.cable.id, unit: "Mtr", quantity: enc.qty(qty), rate: enc.rate("100"), discountPct: 0, gstRate: enc.pct("18"), taxable: enc.money(String(taxable)), taxAmount: enc.money((taxable * 0.18).toFixed(2)), total: enc.money(total.toFixed(2)), receivedQty: enc.qty(qty), acceptedQty: enc.qty(qty), rejectedQty: 0, returnedQty: 0, billedQty: 0 }],
    });
    return { id, lineId };
  }
  const billInput = (p: { id: string; lineId: string }, invoiceNo: string, qty = "100") => ({ poId: p.id, supplierInvoiceNo: invoiceNo, invoiceDate: "2026-12-02", lines: [{ poLineId: p.lineId, itemBrandId: c.ib.cablePolycab, description: "Copper cable", quantity: qty, rate: "100", discountPct: "0", gstRate: "18", unit: "Mtr" }] });
  async function finalBill(p: { id: string; lineId: string }, invoiceNo: string, qty = "100") {
    const b = await bills.createBill(sa, billInput(p, invoiceNo, qty));
    const r = (await bills.billAction(sa, b.id, "submit", { version: 1 })) as { approved: boolean };
    expect(r.approved).toBe(true);
    return b.id;
  }
  const pay = (over: Record<string, unknown>) => payments.createPayment(sa, { direction: "OUT", partyId: c.supplier.id, paymentDate: "2026-12-03", mode: "BANK_TRANSFER", amount: "0", tdsAmount: "0", idempotencyKey: key(), allocations: [], ...over });
  const billDoc = async (id: string) => (await adminDb().doc(`orgs/${orgId}/supplierBills/${id}`).get()).data()!;
  const poLineBilled = async (poId: string) => dec.qty(((await adminDb().doc(`orgs/${orgId}/purchaseOrders/${poId}`).get()).get("lines") as { billedQty: number }[])[0]!.billedQty);

  it("supplier bill: duplicate invoice numbers are refused (also concurrently) until the first is cancelled; billed qty follows approval and never moves stock", async () => {
    const p = await seedPo(c.projectA.id);
    const b1 = await bills.createBill(sa, billInput(p, "INV-001", "40"));
    await expect(bills.createBill(sa, billInput(p, " inv-001 ", "10"))).rejects.toThrow(/already entered/i);
    expect(await poLineBilled(p.id)).toBe("0"); // a draft bill bills nothing
    const submit = (await bills.billAction(sa, b1.id, "submit", { version: 1 })) as { approved: boolean };
    expect(submit.approved).toBe(true);
    expect(await poLineBilled(p.id)).toBe("40");
    // Race: two employees enter the same new invoice number → exactly one wins.
    const race = await Promise.allSettled([bills.createBill(sa, billInput(p, "INV-RACE", "10")), bills.createBill(sa, billInput(p, "inv-race", "10"))]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    // Over-billing the PO is held for an override, not billed.
    const over = await bills.createBill(sa, billInput(p, "INV-OVER", "80"));
    const held = (await bills.billAction(sa, over.id, "submit", { version: 1 })) as { approved: boolean; exceptions: string[] };
    expect(held.approved).toBe(false);
    expect(held.exceptions.length).toBeGreaterThan(0);
    expect(await poLineBilled(p.id)).toBe("40");
    // Cancelling a final bill (Super Admin) restores the PO counter and frees the invoice number.
    const v = (await billDoc(b1.id)).version as number;
    await bills.billAction(sa, b1.id, "cancel", { version: v, note: "Entered twice" });
    expect(await poLineBilled(p.id)).toBe("0");
    await expect(bills.createBill(sa, billInput(p, "INV-001", "10"))).resolves.toBeTruthy();
    // Bills never add stock.
    expect((await adminDb().collection(`orgs/${orgId}/stockMovements`).count().get()).data().count).toBe(0);
  });

  it("supplier advance before the bill, partial then full settlement, over-payment refused, each rupee counted once on the PO", async () => {
    const p = await seedPo(c.projectA.id);
    const adv = await pay({ poId: p.id, projectId: c.projectA.id, amount: "5000" });
    let fin = (await po.getPo(sa, p.id)).financial!;
    expect(fin).toMatchObject({ billed: "0.00", advance: "5000.00", paid: "5000.00", unbilledCommitment: "11800.00", remainingPayment: "6800.00" });
    const billId = await finalBill(p, "INV-ADV");
    // Apply the advance to the bill: allocation, not new money.
    await payments.allocatePayment(sa, adv.id, { documentId: billId, amount: "5000" });
    fin = (await po.getPo(sa, p.id)).financial!;
    expect(fin).toMatchObject({ billed: "11800.00", advance: "0.00", paid: "5000.00", outstanding: "6800.00", remainingPayment: "6800.00" });
    // Over-allocation of a payment / over-payment of a bill are refused.
    await expect(pay({ poId: p.id, projectId: c.projectA.id, amount: "1000", allocations: [{ documentId: billId, amount: "1500" }] })).rejects.toThrow(/allocated/i);
    await expect(pay({ poId: p.id, projectId: c.projectA.id, amount: "9000", allocations: [{ documentId: billId, amount: "9000" }] })).rejects.toThrow(/only .* outstanding/i);
    // Partial then full.
    await pay({ poId: p.id, projectId: c.projectA.id, amount: "3000", allocations: [{ documentId: billId, amount: "3000" }] });
    expect(await billDoc(billId)).toMatchObject({ status: "PARTIALLY_PAID", paidAmount: enc.money("8000") });
    await pay({ poId: p.id, projectId: c.projectA.id, amount: "3800", allocations: [{ documentId: billId, amount: "3800" }] });
    expect(await billDoc(billId)).toMatchObject({ status: "PAID", paidAmount: enc.money("11800") });
    fin = (await po.getPo(sa, p.id)).financial!;
    expect(fin).toMatchObject({ outstanding: "0.00", remainingPayment: "0.00", paid: "11800.00" });
  });

  it("idempotent submit posts one payment; concurrent payments to one bill pay only the open balance", async () => {
    const p = await seedPo(c.projectA.id);
    const billId = await finalBill(p, "INV-CC");
    const k = key();
    const input = { poId: p.id, projectId: c.projectA.id, amount: "1000", idempotencyKey: k, allocations: [{ documentId: billId, amount: "1000" }] };
    const [a, b] = await Promise.all([pay(input), pay(input)]);
    expect(a.id).toBe(b.id);
    expect(await billDoc(billId)).toMatchObject({ paidAmount: enc.money("1000") });
    expect((await adminDb().collection(`orgs/${orgId}/payments`).count().get()).data().count).toBe(1);
    // Two payments each trying to settle the full remaining ₹10,800: exactly one lands.
    const race = await Promise.allSettled([0, 1].map(() => pay({ poId: p.id, projectId: c.projectA.id, amount: "10800", allocations: [{ documentId: billId, amount: "10800" }] })));
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await billDoc(billId)).toMatchObject({ status: "PAID", paidAmount: enc.money("11800") });
  });

  it("allocation reversal and payment cancel restore the bill; Super Admin only; supplier credit note adjusts the outstanding", async () => {
    const p = await seedPo(c.projectA.id);
    const billId = await finalBill(p, "INV-REV");
    const pm = await pay({ poId: p.id, projectId: c.projectA.id, amount: "4000", allocations: [{ documentId: billId, amount: "4000" }] });
    const detail = await payments.getPayment(sa, pm.id);
    const allocId = detail.payment.allocations[0]!.id;
    await payments.reverseAllocation(sa, allocId, "Wrong bill");
    expect(await billDoc(billId)).toMatchObject({ status: "APPROVED", paidAmount: 0 });
    expect((await payments.getPayment(sa, pm.id)).unallocated).toBe("4000.00");
    await expect(payments.reverseAllocation(sa, allocId, "again")).rejects.toThrow(/already reversed/i);
    await payments.allocatePayment(sa, pm.id, { documentId: billId, amount: "4000" });
    const v = (await payments.getPayment(sa, pm.id)).payment.version;
    await payments.cancelPayment(sa, pm.id, v, "Cheque bounced");
    expect(await billDoc(billId)).toMatchObject({ status: "APPROVED", paidAmount: 0 });
    // Supplier credit note: draft → applied reduces the outstanding; more than outstanding refused.
    await expect(notes.createNote(sa, { noteType: "CREDIT", supplierBillId: billId, noteDate: "2026-12-04", reason: "Short supply", taxable: "20000", gstRate: "18" })).rejects.toThrow(/more than/i);
    const n = await notes.createNote(sa, { noteType: "CREDIT", supplierBillId: billId, noteDate: "2026-12-04", reason: "Short supply", taxable: "1000", gstRate: "18" });
    await notes.noteAction(sa, n.id, "approve", { version: 1 });
    expect(await billDoc(billId)).toMatchObject({ adjustedAmount: enc.money("1180") });
    expect((await bills.getBill(sa, billId)).outstanding).toBe("10620.00");
  });

  it("warehouse / office purchases carry no project and never appear in a project's bills or payments", async () => {
    const proj = await seedPo(c.projectA.id);
    const wh = await seedPo(null, { purpose: "WAREHOUSE" });
    const pb = await finalBill(proj, "INV-P");
    const wb = await finalBill(wh, "INV-W");
    expect((await billDoc(wb)).projectId).toBeNull();
    await pay({ poId: wh.id, amount: "2000", allocations: [{ documentId: wb, amount: "2000" }] });
    await pay({ poId: proj.id, projectId: c.projectA.id, amount: "1500", allocations: [{ documentId: pb, amount: "1500" }] });
    const inProject = await bills.listBills(sa, { projectId: c.projectA.id });
    expect(inProject.rows.map((r) => r.id)).toEqual([pb]);
    const payRows = await payments.listPayments(sa, { direction: "OUT", projectId: c.projectA.id });
    expect(payRows.rows).toHaveLength(1);
    // A project bill / payment cannot be mixed with a general-stock PO.
    await expect(bills.createBill(sa, { ...billInput(wh, "INV-X"), projectId: c.projectA.id })).rejects.toThrow(/general-stock/i);
    // A payment cannot settle a bill of another project / general stock.
    await expect(pay({ poId: proj.id, projectId: c.projectA.id, amount: "100", allocations: [{ documentId: wb, amount: "100" }] })).rejects.toThrow(/different project/i);
    expect((await po.getPo(sa, wh.id)).financial).toMatchObject({ billed: "11800.00", paid: "2000.00" });
  });

  it("client receipts: advance, partial and full settlement of certified running bills; applying an advance is not new money; refund and cancel", async () => {
    const so = await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, number: "SO/PAY/1", lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "100", rate: "1000" }] });
    const raBill = async (n: number, net: string, date: string) => {
      const id = randomUUID();
      await adminDb().doc(`orgs/${orgId}/raBills/${id}`).set({ organizationId: orgId, number: `RAB/T/${n}`, raNumber: n, projectId: c.projectA.id, soId: so.id, partyId: c.client.id, billDate: date, status: "CLIENT_CERTIFIED", netPayable: enc.money(net), version: 1, createdAt: nowTs() });
      return id;
    };
    const receipt = (amount: string, extra: Record<string, unknown> = {}) => payments.createPayment(sa, { direction: "IN", partyId: c.client.id, projectId: c.projectA.id, soId: so.id, paymentDate: "2026-12-05", mode: "UPI", amount, tdsAmount: "0", idempotencyKey: key(), allocations: [], ...extra });
    const status = async (id: string) => (await adminDb().doc(`orgs/${orgId}/raBills/${id}`).get()).get("status");
    // Money before any bill is the order's advance.
    const r0 = await receipt("2000");
    expect((await payments.getPayment(sa, r0.id)).unallocated).toBe("2000.00");
    await expect(receipt("100", { allocations: [{ documentId: randomUUID(), amount: "100" }] })).rejects.toThrow(/automatically/i);
    const b1 = await raBill(1, "10000", "2026-12-01");
    // A later receipt settles bill 1 together with the advance (oldest first) — settlement is recalculated on every receipt.
    const r1 = await receipt("5000");
    expect(await status(b1)).toBe("PARTIALLY_PAID");
    const r2 = await receipt("4000");
    expect(await status(b1)).toBe("PAID");
    expect((await payments.getPayment(sa, r2.id)).unallocated).toBe("1000.00");
    // A new certified bill uses the held advance: total money received is unchanged (11,000), only the split changes.
    const b2 = await raBill(2, "3000", "2026-12-04");
    await receipt("500"); // triggers re-settlement
    expect(await status(b2)).toBe("PARTIALLY_PAID");
    const list = await payments.listPayments(sa, { direction: "IN", projectId: c.projectA.id });
    expect(list.summary.gross).toBe("11500.00");
    expect(list.summary.advance).toBe("0.00");
    // Refund needs unallocated advance: none left → refused; cancelling a receipt re-settles the bills.
    await expect(payments.refundClientAdvance(sa, r1.id, { amount: "100", paymentDate: "2026-12-06", mode: "UPI", reason: "Client asked", idempotencyKey: key() })).rejects.toThrow(/unallocated advance/i);
    const v = (await payments.getPayment(sa, r1.id)).payment.version;
    await payments.cancelPayment(sa, r1.id, v, "Wrong client");
    expect(await status(b1)).toBe("PARTIALLY_PAID");
    // A fresh large receipt pays everything and leaves a refundable advance.
    const big = await receipt("20000");
    expect(await status(b1)).toBe("PAID");
    expect(await status(b2)).toBe("PAID");
    const adv = (await payments.getPayment(sa, big.id)).unallocated;
    expect(Number(adv)).toBeGreaterThan(0);
    const rk = key();
    const refund = await payments.refundClientAdvance(sa, big.id, { amount: "1000", paymentDate: "2026-12-06", mode: "BANK_TRANSFER", reason: "Excess advance returned", idempotencyKey: rk });
    expect((await payments.refundClientAdvance(sa, big.id, { amount: "1000", paymentDate: "2026-12-06", mode: "BANK_TRANSFER", reason: "Excess advance returned", idempotencyKey: rk })).id).toBe(refund.id);
    expect((await payments.getPayment(sa, big.id)).unallocated).toBe((Number(adv) - 1000).toFixed(2));
  });
});
