import type { DocumentData } from "firebase-admin/firestore";
import { dec } from "@/lib/firebase/numbers";
import { addMoney, cmpMoney, subMoney } from "@/lib/money";
import { ADVANCE_TRIGGERS } from "./billing-terms";
import { RA_CERTIFIED } from "./shared";

/**
 * What running bills add to "billed", counting a billed advance once.
 *
 * Under delivery billing an order's advance is claimed (with GST) on an advance bill. Later bills carry the full
 * delivered value and deduct part of it as advance recovery: that part was already billed on the advance bill, so it
 * is not billed again. (Their GST already leaves out the advance's GST.) An advance that was only RECEIVED as money
 * marked advance — never billed — is not on any bill, so its recovery stays in the billed value.
 */
type Bill = DocumentData;

const m2 = (v: unknown) => dec.money(v ?? 0);

/** Sales orders whose advance was claimed on a (not cancelled) advance bill. */
export function soIdsWithAdvanceBill(bills: readonly Bill[]): Set<string> {
  const out = new Set<string>();
  for (const b of bills) {
    if (!b.soId || b.status === "CANCELLED") continue;
    if (((b.lines ?? []) as DocumentData[]).some((l) => !!l.termKey && ADVANCE_TRIGGERS.includes(String(l.termTrigger)))) out.add(String(b.soId));
  }
  return out;
}

/** New value (before GST) a bill adds: certified (else claimed) value, less a recovered advance that was already billed. */
export function raBilledTaxable(b: Bill, advanceBilledSos: ReadonlySet<string>): string {
  const gross = (RA_CERTIFIED as readonly string[]).includes(String(b.status)) ? m2(b.certifiedAmount) : m2(b.claimedAmount);
  if (!b.soId || !advanceBilledSos.has(String(b.soId))) return gross;
  const net = subMoney(gross, m2(b.advanceRecovery));
  return cmpMoney(net, "0") > 0 ? net : "0.00";
}

/** New value (incl. GST) a bill adds to "billed". */
export const raBilledValue = (b: Bill, advanceBilledSos: ReadonlySet<string>) => addMoney(raBilledTaxable(b, advanceBilledSos), m2(b.gstAmount));
