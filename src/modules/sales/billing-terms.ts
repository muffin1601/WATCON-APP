import { divRound, fmtMoney, money, toUnits } from "@/lib/money";
import { TRIGGERS, type TermScope, type Trigger } from "@/modules/commercial/payment-terms";

/**
 * Running-bill claims by payment terms — pure and decimal-safe (integer paise), shared by the bill form (preview)
 * and the server (the amounts it saves).
 *
 * Billing method of a sales order:
 *  - DELIVERY (default): bills claim delivered (challan) quantity × rate. Advance-type terms (advance / on order /
 *    on drawings) are claimed on an advance bill; later bills recover that advance as a % of the delivered value.
 *  - TERMS: bills claim each payment term's % as it falls due — advance on approval, "on delivery" in proportion to
 *    what has been delivered, other events once marked reached (fixed-date terms on their date). The terms add up
 *    to the order value, so nothing is recovered.
 *
 * A term is claimed PER_ITEM (its % of every order line, line by line) or on the TOTAL (one line per GST rate,
 * since a bill line carries one rate). Amounts are on the value before GST; each line's GST is added on the bill.
 * Claims are cumulative: what is due to date minus what earlier bills already claimed, so rounding never drifts
 * and a term never exceeds its share of the order.
 */

export const BILLING_METHODS = { DELIVERY: "Delivery (challans)", TERMS: "Payment milestones" } as const;
export type BillingMethod = keyof typeof BILLING_METHODS;

/** Terms collected before the work: claimed on the advance bill under delivery billing, then recovered. */
export const ADVANCE_TRIGGERS: readonly string[] = ["ADVANCE", "ON_ORDER", "ON_DRAWINGS"];
/** Terms that fall due as material is delivered (in proportion). */
const DELIVERY_TRIGGERS: readonly string[] = ["ON_DELIVERY", "NET_DAYS"];

export type TermLine = { id: string; lineNo: number; kind: string; description: string; taxable: string; quantity: string; deliveredQty: string; gstRate: string };
export type TermMilestone = { id: string; label: string; basis: string; percent: string | null; amount: string; trigger: string; scope: TermScope; achieved: boolean; dueDate: string | null };
export type TermSo = { total: string; lines: TermLine[]; milestones: TermMilestone[] };

/** One claimable instalment line of a bill. `key` identifies it across bills (term + item, or term + GST rate). */
export type TermClaim = {
  key: string;
  milestoneId: string;
  label: string;
  trigger: string;
  scope: TermScope;
  /** PER_ITEM: the order line; TOTAL: null. */
  soLineId: string | null;
  lineNo: number;
  description: string;
  gstRate: string;
  /** Value the term's share is taken of (before GST): the line's value, or the order value at this GST rate. */
  base: string;
  /** The term's share of the order, e.g. "30" (fixed-amount terms are converted to their share). */
  pct: string;
  /** The term's full amount on this base (before GST). */
  full: string;
  /** Due to date (before GST). */
  due: string;
  /** Already claimed on earlier bills (before GST). */
  claimed: string;
  /** Can be claimed on this bill = due − claimed (never negative). */
  claimable: string;
  /** Why this much is due, e.g. "40% delivered", "Marked reached", "Not reached yet". */
  reason: string;
};

export const termKey = (milestoneId: string, soLineId: string | null, gstRate: string) => `${milestoneId}|${soLineId ?? `gst:${Number(gstRate)}`}`;

const B0 = BigInt(0);
const B1 = BigInt(1);
const Q = (v: string) => toUnits(v || "0", 3);

type Factor = { num: bigint; den: bigint; reason: string };

/** Share of a term's amount due now (num / den). */
function dueFactor(m: TermMilestone, line: TermLine | null, orderDelivered: { num: bigint; den: bigint }, opts: { today: string; final: boolean }): Factor {
  if (opts.final) return { num: B1, den: B1, reason: "Final bill" };
  if (m.achieved) return { num: B1, den: B1, reason: "Marked reached" };
  const t = m.trigger as Trigger;
  if (t === "ADVANCE" || t === "ON_ORDER") return { num: B1, den: B1, reason: "Due on order approval" };
  if (t === "ON_DATE") return m.dueDate && m.dueDate <= opts.today ? { num: B1, den: B1, reason: "Due date reached" } : { num: B0, den: B1, reason: m.dueDate ? `Due on ${m.dueDate}` : "No date set" };
  if (DELIVERY_TRIGGERS.includes(t)) {
    // Material lines: their own delivered share. Services / installation and order-total terms: the order's.
    if (line && line.kind === "MATERIAL") {
      const qty = Q(line.quantity);
      if (qty <= B0) return { num: B0, den: B1, reason: "No quantity" };
      const got = Q(line.deliveredQty) < qty ? (Q(line.deliveredQty) > B0 ? Q(line.deliveredQty) : B0) : qty;
      return { num: got, den: qty, reason: `${pctText(got, qty)} delivered` };
    }
    if (orderDelivered.den <= B0) return { num: B0, den: B1, reason: "Due as material is delivered" };
    return { ...orderDelivered, reason: `${pctText(orderDelivered.num, orderDelivered.den)} of the material delivered` };
  }
  return { num: B0, den: B1, reason: `${TRIGGERS[t] ?? "Event"} — mark it reached on the order` };
}

const pctText = (num: bigint, den: bigint) => `${Math.round(Number((num * BigInt(10000)) / den) / 100)}%`;

/** The term's share as a factor of any base: % for PERCENT, amount ÷ order total for a fixed amount. */
function share(m: TermMilestone, total: string): { num: bigint; den: bigint; pct: string } {
  if (m.basis === "AMOUNT") {
    const den = money(total);
    if (den <= B0) return { num: B0, den: B1, pct: "0" };
    const num = money(m.amount);
    return { num, den, pct: (Number((num * BigInt(1000000)) / den) / 10000).toFixed(4).replace(/\.?0+$/, "") };
  }
  const p = m.percent ?? "0";
  return { num: toUnits(p, 4), den: toUnits("100", 4), pct: String(Number(p)) };
}

/**
 * Claimable instalments of `so`'s payment terms. `claimed` maps a claim key to the amount (before GST) earlier
 * bills claimed. `only` limits the terms (e.g. advance-type terms for an advance bill under delivery billing).
 */
export function termClaims(so: TermSo, claimed: Map<string, string>, opts: { today: string; final?: boolean; only?: (m: TermMilestone) => boolean }): TermClaim[] {
  const final = !!opts.final;
  // Order delivered share, by material value.
  let dNum = B0;
  let dDen = B0;
  for (const l of so.lines) {
    if (l.kind !== "MATERIAL") continue;
    const qty = Q(l.quantity);
    const val = money(l.taxable);
    if (qty <= B0 || val <= B0) continue;
    const got = Q(l.deliveredQty) < qty ? (Q(l.deliveredQty) > B0 ? Q(l.deliveredQty) : B0) : qty;
    dDen += val;
    dNum += divRound(val * got, qty);
  }
  const orderDelivered = { num: dNum, den: dDen };
  const out: TermClaim[] = [];
  for (const m of so.milestones) {
    if (opts.only && !opts.only(m)) continue;
    const sh = share(m, so.total);
    const add = (soLineId: string | null, lineNo: number, description: string, gstRate: string, baseP: bigint, f: Factor) => {
      const fullP = divRound(baseP * sh.num, sh.den);
      const dueP = f.den > B0 ? divRound(fullP * f.num, f.den) : B0;
      const key = termKey(m.id, soLineId, gstRate);
      const claimedP = money(claimed.get(key) ?? "0");
      const left = dueP - claimedP;
      out.push({ key, milestoneId: m.id, label: m.label, trigger: m.trigger, scope: m.scope, soLineId, lineNo, description, gstRate, base: fmtMoney(baseP), pct: sh.pct, full: fmtMoney(fullP), due: fmtMoney(dueP), claimed: fmtMoney(claimedP), claimable: fmtMoney(left > B0 ? left : B0), reason: f.reason });
    };
    if (m.scope === "TOTAL") {
      const byRate = new Map<string, bigint>();
      for (const l of so.lines) byRate.set(String(Number(l.gstRate)), (byRate.get(String(Number(l.gstRate))) ?? B0) + money(l.taxable));
      const f = dueFactor(m, null, orderDelivered, { today: opts.today, final });
      for (const [rate, base] of [...byRate].sort((a, b) => Number(b[0]) - Number(a[0]))) if (base > B0) add(null, 10000, byRate.size > 1 ? `Order value at GST ${rate}%` : "Order value", rate, base, f);
    } else {
      for (const l of [...so.lines].sort((a, b) => a.lineNo - b.lineNo)) {
        const base = money(l.taxable);
        if (base <= B0) continue;
        add(l.id, l.lineNo, l.description, String(Number(l.gstRate)), base, dueFactor(m, l, orderDelivered, { today: opts.today, final }));
      }
    }
  }
  return out;
}

/** Description printed on a bill line for a term instalment, e.g. "Advance 30% — 1. Pump" / "Advance 30% of order value". */
export function termLineText(c: { label: string; pct: string; scope: TermScope; description: string }) {
  const head = `${c.label} ${c.pct}%`;
  return c.scope === "TOTAL" ? `${head} of ${c.description.charAt(0).toLowerCase()}${c.description.slice(1)}` : `${head} — ${c.description}`;
}
