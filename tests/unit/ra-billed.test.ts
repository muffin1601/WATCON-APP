import { describe, expect, it } from "vitest";
import { addMoney } from "@/lib/money";
import { raBilledTaxable, raBilledValue, soIdsWithAdvanceBill } from "@/modules/sales/ra-billed";

/** Bills as stored in Firestore: money in paise. */
const rs = (v: number) => Math.round(v * 100);

/** Order of ₹4,32,000 + 18% GST; 50% advance billed on RA-1, then a delivery bill of ₹2,16,000 recovering 50%. */
const advanceBill = { soId: "so1", status: "CLIENT_CERTIFIED", certifiedAmount: rs(216000), gstAmount: rs(38880), advanceRecovery: 0, lines: [{ termKey: "m1", termTrigger: "ADVANCE" }] };
const deliveryBill = { soId: "so1", status: "CLIENT_CERTIFIED", certifiedAmount: rs(216000), gstAmount: rs(19440), advanceRecovery: rs(108000), lines: [{ soLineId: "l1", claimedQty: 10 }] };

describe("billed value counts a billed advance once", () => {
  it("finds orders with an advance bill (cancelled ones ignored)", () => {
    expect([...soIdsWithAdvanceBill([advanceBill, deliveryBill])]).toEqual(["so1"]);
    expect(soIdsWithAdvanceBill([{ ...advanceBill, status: "CANCELLED" }]).size).toBe(0);
    expect(soIdsWithAdvanceBill([{ ...advanceBill, lines: [{ termKey: "m2", termTrigger: "ON_DELIVERY" }] }]).size).toBe(0);
  });

  it("takes the recovered advance off a later bill when the advance was billed", () => {
    const adv = soIdsWithAdvanceBill([advanceBill, deliveryBill]);
    expect(raBilledTaxable(advanceBill, adv)).toBe("216000.00");
    expect(raBilledTaxable(deliveryBill, adv)).toBe("108000.00");
    expect(raBilledValue(deliveryBill, adv)).toBe("127440.00");
    // Advance + delivery bill = the value actually billed so far (₹3,24,000 + GST charged once).
    expect(addMoney(raBilledValue(advanceBill, adv), raBilledValue(deliveryBill, adv))).toBe("382320.00");
  });

  it("keeps the full value when the advance was only received as money", () => {
    const adv = soIdsWithAdvanceBill([deliveryBill]);
    expect(raBilledTaxable(deliveryBill, adv)).toBe("216000.00");
    expect(raBilledTaxable({ ...deliveryBill, soId: null, clientPoId: "c1" }, adv)).toBe("216000.00");
  });

  it("uses the claimed value before certification", () => {
    const adv = new Set(["so1"]);
    expect(raBilledTaxable({ ...deliveryBill, status: "SUBMITTED", certifiedAmount: 0, claimedAmount: rs(200000) }, adv)).toBe("92000.00");
  });
});
