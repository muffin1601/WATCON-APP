import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators } from "./helpers";
import { freshInstall, signIn } from "./fixtures";
import { setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Client address book (billing / delivery addresses on the party) and the bill-to / ship-to snapshots frozen on
 * sales orders: defaults, validation, deactivation, and that later edits never change an existing order.
 */
describe.skipIf(!hasEmulators)("Client addresses (emulator)", async () => {
  const book = await import("@/modules/parties/addresses.fs");
  const parties = await import("@/modules/parties/service");
  const sales = await import("@/modules/sales/sales-order");
  const { salesOrderPdf, raBillPdf } = await import("@/modules/sales/pdf");
  const runningBills = await import("@/modules/sales/so-running-bill");
  const raBills = await import("@/modules/sales/ra-bill");
  const challans = await import("@/modules/stores/challan");
  const { adminDb } = await import("@/lib/firebase/admin");
  const { enc } = await import("@/lib/firebase/numbers");
  const { systemLocationsFs } = await import("@/modules/commercial/core.fs");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let c: Commercial;
  let orgId: string;

  const HO = { kind: "BILLING", label: "Head Office", name: "Acme Infra Pvt Ltd", address: "12 MG Road", city: "Bengaluru", pincode: "560001", gstin: "29AAPFU0939F1ZR", isDefaultBilling: true };
  const SITE = { kind: "DELIVERY", label: "Noida Site", name: "Acme Site Store", address: "Plot 4, Sector 62", city: "Noida", stateCode: "09", pincode: "201301", contactPerson: "Ravi", phone: "9876543210", isDefaultDelivery: true };
  const soInput = (extra: Record<string, unknown> = {}) => ({ projectId: c.projectA.id, partyId: c.client.id, orderDate: "2026-12-01", lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "5", rate: "100", gstRate: "18" }], ...extra });

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    c = await setupCommercial(sa);
    // The company is registered in Maharashtra (27), like the client's registered address.
    await adminDb().doc(`orgs/${orgId}/settings/org`).set({ stateCode: "27" }, { merge: true });
  });

  it("validates addresses and keeps one default of each kind", async () => {
    // Field-level messages (the form shows them under each field).
    const fieldErrors = (p: Promise<unknown>) => p.then(() => null, (e: { fieldErrors?: Record<string, string> }) => e.fieldErrors ?? null);
    expect((await fieldErrors(book.savePartyAddress(sa, c.client.id, null, { ...HO, gstin: "29AAPFU0939F1ZX" })))?.gstin).toBe("GSTIN check digit is invalid — please re-check it.");
    expect((await fieldErrors(book.savePartyAddress(sa, c.client.id, null, { ...SITE, gstin: "29AAPFU0939F1ZR" })))?.gstin).toBe("GSTIN belongs on a billing address.");
    expect((await fieldErrors(book.savePartyAddress(sa, c.client.id, null, { ...SITE, isDefaultBilling: true })))?.isDefaultBilling).toBe("A delivery-only address cannot be the default billing address.");
    expect((await fieldErrors(book.savePartyAddress(sa, c.client.id, null, { ...HO, gstin: null })))?.stateCode).toBe("Choose the state (it decides CGST + SGST or IGST).");
    const ho = await book.savePartyAddress(sa, c.client.id, null, HO);
    await expect(book.savePartyAddress(sa, c.client.id, null, HO)).rejects.toThrow(/already labelled/);
    const branch = await book.savePartyAddress(sa, c.client.id, null, { ...HO, label: "Mumbai Branch", gstin: "27AAPFU0939F1ZV", address: "Andheri" });
    const p = await parties.getParty(sa, c.client.id);
    // The newer default replaced the older one; state comes from the GSTIN.
    expect(p.addresses.map((a) => [a.label, a.isDefaultBilling, a.stateCode])).toEqual([["Head Office", false, "29"], ["Mumbai Branch", true, "27"]]);
    expect(ho.id).not.toBe(branch.id);
    // Deactivating the default clears it; the address stays in the book.
    await book.setPartyAddressStatus(sa, c.client.id, branch.id, "INACTIVE");
    const after = await parties.getParty(sa, c.client.id);
    expect(after.addresses.find((a) => a.id === branch.id)).toMatchObject({ status: "INACTIVE", isDefaultBilling: false });
    // Only active addresses go to the forms.
    const opts = await parties.partyOptions(sa, "client");
    expect(opts.find((o) => o.id === c.client.id)!.addresses.map((a) => a.label)).toEqual(["Head Office"]);
  });

  it("sales order: defaults, explicit choices, snapshot frozen against later edits, PDF panels", async () => {
    // No book yet: bill-to is the registered profile, delivery is the typed address.
    const legacy = await sales.createSalesOrder(sa, soInput({ deliveryAddress: "Plot 7, Pune" }));
    const l = (await sales.getSalesOrder(sa, legacy.id)).so;
    expect(l.billTo).toMatchObject({ source: "REGISTERED", addressId: null });
    expect(l.shipTo).toBeNull();
    expect(l.deliveryAddress).toBe("Plot 7, Pune");

    const ho = await book.savePartyAddress(sa, c.client.id, null, HO);
    const site = await book.savePartyAddress(sa, c.client.id, null, SITE);

    // Omitted choices → the client's defaults.
    const so = await sales.createSalesOrder(sa, soInput());
    let d = (await sales.getSalesOrder(sa, so.id)).so;
    expect(d.billTo).toMatchObject({ source: "BOOK", addressId: ho.id, name: "Acme Infra Pvt Ltd", gstin: "29AAPFU0939F1ZR", stateCode: "29" });
    expect(d.shipTo).toMatchObject({ addressId: site.id, name: "Acme Site Store", stateCode: "09" });
    expect(d.deliveryAddress).toBe("Acme Site Store, Plot 4, Sector 62, Noida – 201301, Uttar Pradesh");

    // Explicit: registered bill-to and a typed delivery address.
    const so2 = await sales.createSalesOrder(sa, soInput({ billToAddressId: "REGISTERED", shipToAddressId: "MANUAL", deliveryAddress: "Gate 2" }));
    const d2 = (await sales.getSalesOrder(sa, so2.id)).so;
    expect(d2.billTo?.source).toBe("REGISTERED");
    expect([d2.shipTo, d2.deliveryAddress]).toEqual([null, "Gate 2"]);

    // Wrong role / another client's address is refused.
    await expect(sales.createSalesOrder(sa, soInput({ billToAddressId: site.id }))).rejects.toThrow(/delivery-only/);
    await expect(sales.createSalesOrder(sa, soInput({ shipToAddressId: "6f1c2b8e-0000-4000-8000-000000000000" }))).rejects.toThrow(/not in this client's address book/);

    // Editing the book does not change the order already made.
    await book.savePartyAddress(sa, c.client.id, ho.id, { ...HO, name: "Acme Infra Limited" });
    d = (await sales.getSalesOrder(sa, so.id)).so;
    expect(d.billTo?.name).toBe("Acme Infra Pvt Ltd");

    const pdf = await salesOrderPdf(sa, so.id);
    expect(pdf.panels.map((p) => [p.title, p.heading])).toEqual([["Bill to", "Acme Infra Pvt Ltd"], ["Ship to", "Acme Site Store"]]);
  });

  it("amendment can change the ship-to; an inactive address already on the order is kept", async () => {
    const ho = await book.savePartyAddress(sa, c.client.id, null, HO);
    const site = await book.savePartyAddress(sa, c.client.id, null, SITE);
    const so = await sales.createSalesOrder(sa, soInput());
    await sales.salesOrderAction(sa, so.id, "submit", { version: (await sales.getSalesOrder(sa, so.id)).so.version });
    const cur = (await sales.getSalesOrder(sa, so.id)).so;
    const lines = cur.lines.map((x) => ({ id: x.id, itemBrandId: x.itemBrandId, quantity: x.quantity, rate: x.rate, gstRate: x.gstRate }));

    // Site made inactive: an amendment that keeps it (changing only quantity) still goes through with the old copy.
    await book.setPartyAddressStatus(sa, c.client.id, site.id, "INACTIVE");
    const keep = await sales.requestSoAmendment(sa, so.id, { reason: "More cable please", billToAddressId: ho.id, shipToAddressId: site.id, lines: [{ ...lines[0]!, quantity: "6" }] });
    await sales.decideSoAmendment(sa, keep.id, "approve", null);
    let d = (await sales.getSalesOrder(sa, so.id)).so;
    expect(d.shipTo).toMatchObject({ addressId: site.id, name: "Acme Site Store" });

    // Moving delivery to a new site is a header-only change and is accepted as an amendment.
    const site2 = await book.savePartyAddress(sa, c.client.id, null, { ...SITE, label: "Pune Site", name: "Acme Pune", stateCode: "27", city: "Pune", pincode: "411001" });
    const lines2 = d.lines.map((x) => ({ id: x.id, itemBrandId: x.itemBrandId, quantity: x.quantity, rate: x.rate, gstRate: x.gstRate }));
    const move = await sales.requestSoAmendment(sa, so.id, { reason: "Deliver to Pune instead", billToAddressId: ho.id, shipToAddressId: site2.id, lines: lines2 });
    await sales.decideSoAmendment(sa, move.id, "approve", null);
    d = (await sales.getSalesOrder(sa, so.id)).so;
    expect(d.shipTo).toMatchObject({ addressId: site2.id, name: "Acme Pune", stateCode: "27" });
    expect(d.revision).toBe(2);
  });

  const confirmSo = async (id: string) => sales.salesOrderAction(sa, id, "submit", { version: (await sales.getSalesOrder(sa, id)).so.version });
  /** What the delivery refresh maintains: delivered quantity on the order's first line. */
  const markDelivered = async (soId: string, qty: string) => {
    const ref = adminDb().doc(`orgs/${orgId}/salesOrders/${soId}`);
    const lines = ((await ref.get()).get("lines") as Record<string, unknown>[]).map((l, i) => (i === 0 ? { ...l, deliveredQty: enc.qty(qty) } : l));
    await ref.update({ lines });
  };

  it("GST follows the bill-to: same state → CGST + SGST, another state's registration → IGST", async () => {
    const ho = await book.savePartyAddress(sa, c.client.id, null, HO); // Karnataka (29)
    const local = await sales.createSalesOrder(sa, soInput({ billToAddressId: "REGISTERED" }));
    expect((await sales.getSalesOrder(sa, local.id)).so).toMatchObject({ taxMode: "INTRA", placeOfSupply: "27" });
    const branch = await sales.createSalesOrder(sa, soInput({ billToAddressId: ho.id }));
    expect((await sales.getSalesOrder(sa, branch.id)).so).toMatchObject({ taxMode: "INTER", placeOfSupply: "29" });
    const pdf = await salesOrderPdf(sa, branch.id);
    expect(pdf.facts?.find((f) => f.label === "Place of supply")?.value).toBe("Karnataka (29)");
  });

  it("running bill and client challan copy the order's addresses; an amendment cannot flip GST once billed", async () => {
    const ho = await book.savePartyAddress(sa, c.client.id, null, HO);
    const site = await book.savePartyAddress(sa, c.client.id, null, SITE);
    const so = await sales.createSalesOrder(sa, soInput({ billToAddressId: "REGISTERED", shipToAddressId: site.id }));
    await confirmSo(so.id);

    // Client delivery challan (draft): consignee = the order's ship-to.
    const { WAREHOUSE } = await systemLocationsFs(orgId);
    const line = (await sales.getSalesOrder(sa, so.id)).so.lines[0]!;
    const dc = await challans.createChallan(sa, { type: "CLIENT_DELIVERY", projectId: c.projectA.id, fromLocationId: WAREHOUSE, partyId: c.client.id, soId: so.id, dispatchDate: "2026-12-02", lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "2", soLineId: line.id }] });
    const ch = (await challans.getChallan(sa, dc.id)).challan;
    expect(ch.shipTo).toMatchObject({ addressId: site.id, name: "Acme Site Store" });
    expect(ch.billTo).toMatchObject({ source: "REGISTERED", stateCode: "27" });

    // Running bill: bill-to, ship-to and place of supply frozen from the order.
    await markDelivered(so.id, "5");
    const rb = await runningBills.generateSoRunningBill(sa, { soId: so.id });
    const bill = (await raBills.getRaBill(sa, rb.id)).bill;
    expect(bill.billTo).toMatchObject({ source: "REGISTERED", stateCode: "27" });
    expect(bill.shipTo).toMatchObject({ addressId: site.id });
    expect(bill.placeOfSupply).toBe("27");
    const pdf = await raBillPdf(sa, rb.id);
    expect(pdf.panels[0]!.title).toBe("Bill to");

    // Moving the bill-to to the Karnataka registration would turn CGST + SGST into IGST: refused while bills exist.
    const cur = (await sales.getSalesOrder(sa, so.id)).so;
    const lines = cur.lines.map((x) => ({ id: x.id, itemBrandId: x.itemBrandId, quantity: x.quantity, rate: x.rate, gstRate: x.gstRate }));
    await expect(sales.requestSoAmendment(sa, so.id, { reason: "Bill the Bengaluru office", billToAddressId: ho.id, shipToAddressId: site.id, lines })).rejects.toThrow(/running bill is already raised/);
    // A change that keeps the GST type (new delivery site) is still fine.
    const site2 = await book.savePartyAddress(sa, c.client.id, null, { ...SITE, label: "Pune Site", name: "Acme Pune", stateCode: "27", city: "Pune", pincode: "411001" });
    const ok = await sales.requestSoAmendment(sa, so.id, { reason: "Deliver to Pune instead", billToAddressId: "REGISTERED", shipToAddressId: site2.id, lines });
    await sales.decideSoAmendment(sa, ok.id, "approve", null);
    // The bill already raised keeps the ship-to it was made with.
    expect((await raBills.getRaBill(sa, rb.id)).bill.shipTo?.addressId).toBe(site.id);
  });
});
