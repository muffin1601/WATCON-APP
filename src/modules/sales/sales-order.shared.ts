import { z } from "zod";
import { addMoney, divRound, fmtMoney, lineAmounts, money, toUnits } from "@/lib/money";
import { dateString, optionalText, text, uuid } from "@/lib/validations/common";
import { BILL_TO_REGISTERED, SHIP_TO_MANUAL } from "@/modules/parties/addresses";
import { milestonesSchema } from "@/modules/commercial/payment-terms";
import { gstRateField, optPct, projectIdField, qtyField, rateField } from "@/modules/commercial/pricing";
import { optDate, optId } from "./shared";

export const SO_LINE_KINDS = ["MATERIAL", "SERVICE", "INSTALLATION"] as const;

const soLineSchema = z.object({
  id: optId,
  clientPoLineId: optId,
  itemBrandId: optId,
  /**
   * Brands allowed on this line (item–brand ids of ONE item): any of them may be bought and sent to site.
   * Omitted = just `itemBrandId`. The server sets `itemBrandId` to the first of them.
   */
  allowedItemBrandIds: z.array(uuid).max(30, "Up to 30 brands per line.").optional(),
  /** MATERIAL (needs an item–brand; drives planning) · SERVICE · INSTALLATION. Default: MATERIAL when an item is picked. */
  kind: z.enum(SO_LINE_KINDS).optional(),
  /** Item name on the first line, then its specs (multi-line, from the item list). */
  description: optionalText("Description", 1500),
  /** Part of the order this line belongs to (e.g. "Swimming Pool"); lines are totalled by part. */
  part: optionalText("Part", 120),
  hsnSac: optionalText("HSN/SAC", 10),
  unit: optionalText("Unit", 20),
  quantity: qtyField,
  rate: rateField,
  discountPct: optPct,
  /**
   * The line's own discount, as typed on the line. With an extra discount on the order, the server works out
   * `discountPct` (the discount actually applied) from this and the extra discount; without one they are equal.
   */
  itemDiscountPct: optPct,
  gstRate: gstRateField,
  /**
   * INSTALLATION lines added from a material line remember how the charge was entered (shown again on edit):
   * PERCENT of the material line's net rate, or ₹ PER_UNIT. Quantity / rate stay the billed truth.
   * ORDER_PERCENT: one installation line for the whole order, installValue % of the other lines'
   * value after discount (the server recalculates its rate; quantity is 1).
   */
  installBasis: z.enum(["PERCENT", "PER_UNIT", "ORDER_PERCENT"]).nullable().optional(),
  installValue: z.string().trim().regex(/^\d{1,12}(\.\d{1,4})?$/, "Enter a valid installation value.").nullable().optional(),
});

export const EXTRA_DISCOUNT_MODES = ["PERCENT", "AMOUNT"] as const;
export type ExtraDiscount = { mode: (typeof EXTRA_DISCOUNT_MODES)[number]; value: string };

/** Extra discount on the order total, on top of the line discounts: a % or a ₹ amount. */
export const extraDiscountSchema = z
  .object({
    mode: z.enum(EXTRA_DISCOUNT_MODES),
    value: z.string().trim().regex(/^\d{1,14}(\.\d{1,2})?$/, "Enter the extra discount as a number (up to 2 decimals)."),
  })
  .nullable()
  .optional();

/** Bill-to: a book address id or "REGISTERED"; ship-to: a book address id or "MANUAL" (typed delivery address). Omitted = client default. */
const billToField = z.union([uuid, z.literal(BILL_TO_REGISTERED)]).optional();
const shipToField = z.union([uuid, z.literal(SHIP_TO_MANUAL)]).optional();

const headerFields = {
  extraDiscount: extraDiscountSchema,
  billToAddressId: billToField,
  shipToAddressId: shipToField,
  /** What running bills claim: delivered value (DELIVERY, default) or payment-term instalments (TERMS). Omitted = unchanged. */
  billingMethod: z.enum(["DELIVERY", "TERMS"]).optional(),
  deliveryDate: optDate,
  deliveryAddress: optionalText("Delivery address", 500),
  deliverySchedule: optionalText("Delivery schedule", 1000),
  billingSchedule: optionalText("Billing schedule", 1000),
  paymentTerms: optionalText("Payment terms", 500),
  notes: optionalText("Notes", 2000),
  lines: z.array(soLineSchema).min(1, "Add at least one line.").max(500),
};

export const soSchema = z.object({
  projectId: projectIdField,
  partyId: uuid,
  clientPoId: optId,
  orderDate: dateString,
  ...headerFields,
  /** Payment schedule; omitted = unchanged (none on create). The form defaults to 50% / 40% / 10%. */
  milestones: milestonesSchema.optional(),
});
export const soAmendmentSchema = z.object({ reason: text("Reason", 1000, 5), ...headerFields });

export const soListQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  status: z.string().max(30).optional().catch(undefined),
  projectId: uuid.optional().catch(undefined),
  partyId: uuid.optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(200).catch(20).default(20),
});

/**
 * The order-level installation charge (e.g. "Drawings, Installation, Testing & Commissioning @12%"):
 * `pct`% of the value after discount of every other line, rounded to the paisa.
 */
export function orderInstallAmount(lines: { quantity: string; rate: string; discountPct?: string | null; installBasis?: string | null }[], pct: string): string {
  const base = addMoney("0.00", ...lines.filter((l) => l.installBasis !== "ORDER_PERCENT").map((l) => lineAmounts({ qty: l.quantity || "0", rate: l.rate || "0", discountPct: l.discountPct || "0", gstRate: "0" }, "INTER").taxable));
  return fmtMoney(divRound(money(base) * toUnits(pct || "0", 2), BigInt(10000)));
}

type DiscLine = { quantity: string; rate: string; discountPct?: string | null; itemDiscountPct?: string | null; installBasis?: string | null };
export type ExtraDiscountResult = {
  /** Discount % actually applied to each line (2 decimals), in the same order as the input. */
  pcts: string[];
  /** Order value after the line discounts: what the extra discount is taken from. */
  base: string;
  /** Extra discount actually taken off (₹). */
  amount: string;
  /** Set when the extra discount cannot be applied (e.g. more than the order value). */
  error: string | null;
};

const HUNDRED = 10000; // 100% in hundredths of a percent
const toBp = (v: string | null | undefined): number => {
  try {
    return Math.min(HUNDRED, Math.max(0, Number(toUnits(v || "0", 2))));
  } catch {
    return 0;
  }
};
const fromBp = (bp: number) => (bp / 100).toFixed(2).replace(/\.?0+$/, "") || "0";
/** Line value after a discount of `bp` hundredths of a percent, in paise. Unreadable input counts as 0. */
const valueAt = (l: DiscLine, bp: number): number => {
  try {
    return Number(money(lineAmounts({ qty: l.quantity || "0", rate: l.rate || "0", discountPct: fromBp(bp), gstRate: "0" }, "INTER").taxable));
  } catch {
    return 0;
  }
};
/** a% then b% off = one combined discount (e.g. 10% + 5% = 14.5%). */
const stack = (a: number, b: number) => HUNDRED - Math.round(((HUNDRED - a) * (HUNDRED - b)) / HUNDRED);

/**
 * Extra discount on the order total, shared across the lines so GST and running bills stay right.
 *
 * Each line first gets its own discount (`itemDiscountPct`, else `discountPct`); the extra discount then comes off
 * the total of every line except the order-level installation line (that one is worked out afterwards from the
 * discounted total). A % is applied to every line on top of its own discount. A ₹ amount is spread in proportion
 * to each line's value, then fine-tuned line by line so the total comes off as close to the exact amount as
 * 2-decimal percentages allow (usually within a few paise).
 */
export function applyExtraDiscount(lines: DiscLine[], extra: ExtraDiscount | null | undefined): ExtraDiscountResult {
  const eligible = (l: DiscLine) => l.installBasis !== "ORDER_PERCENT";
  const own = lines.map((l) => toBp(l.itemDiscountPct ?? l.discountPct));
  const pcts = lines.map((l, i) => (eligible(l) ? fromBp(own[i]!) : String(l.discountPct ?? "0")));
  const idx = lines.map((_, i) => i).filter((i) => eligible(lines[i]!));
  const base = idx.reduce((a, i) => a + valueAt(lines[i]!, own[i]!), 0);
  const result = (error: string | null = null, eff?: number[]): ExtraDiscountResult => {
    const after = eff ? idx.reduce((a, i) => a + valueAt(lines[i]!, eff[i]!), 0) : base;
    return { pcts: eff ? lines.map((l, i) => (eligible(l) ? fromBp(eff[i]!) : pcts[i]!)) : pcts, base: fmtMoney(BigInt(base)), amount: fmtMoney(BigInt(base - after)), error };
  };
  const value = Number(extra?.value);
  if (!extra || !Number.isFinite(value) || value <= 0) return result();

  if (extra.mode === "PERCENT") {
    const p = toBp(extra.value);
    if (value > 100) return result("The extra discount must be 100% or less.");
    return result(null, own.map((d) => stack(d, p)));
  }

  let target: number;
  try {
    target = Number(money(extra.value));
  } catch {
    return result("Enter the extra discount as a number.");
  }
  if (target > base) return result(`The extra discount is more than the order value after line discounts (₹${fmtMoney(BigInt(base))}).`);
  const p0 = (target / base) * HUNDRED;
  const eff = own.map((d) => Math.min(HUNDRED, Math.max(d, HUNDRED - Math.round(((HUNDRED - d) * (HUNDRED - p0)) / HUNDRED))));
  // Residual = discount given − discount wanted (paise). Nudge the biggest lines first, then the smaller ones finish it off.
  let residual = base - idx.reduce((a, i) => a + valueAt(lines[i]!, eff[i]!), 0) - target;
  const bySize = [...idx].sort((a, b) => valueAt(lines[b]!, 0) - valueAt(lines[a]!, 0));
  for (const i of bySize) {
    if (residual === 0) break;
    const step = valueAt(lines[i]!, 0) / HUNDRED; // paise per 0.01%
    if (step <= 0) continue;
    const k = Math.round(residual / step);
    if (k === 0) continue;
    const next = Math.min(HUNDRED, Math.max(own[i]!, eff[i]! - k));
    residual -= valueAt(lines[i]!, next) - valueAt(lines[i]!, eff[i]!);
    eff[i] = next;
  }
  // Finer: one step on a line moves the discount by 0.01% of that line, so try small opposite moves on two of the
  // smallest lines together, which usually lands within a few paise.
  if (residual !== 0) {
    const R = 4;
    const fine = idx.filter((i) => valueAt(lines[i]!, 0) > 0).sort((a, b) => valueAt(lines[a]!, 0) - valueAt(lines[b]!, 0)).slice(0, 12);
    const options = fine.map((i) => {
      const now = valueAt(lines[i]!, eff[i]!);
      const out: { bp: number; delta: number }[] = [];
      for (let k = -R; k <= R; k++) {
        const bp = Math.min(HUNDRED, Math.max(own[i]!, eff[i]! + k));
        out.push({ bp, delta: now - valueAt(lines[i]!, bp) }); // extra discount gained (paise)
      }
      return out;
    });
    let best = { r: residual, x: -1, y: -1, a: R, b: R };
    for (let x = 0; x < fine.length; x++) {
      for (let y = x + 1; y < fine.length; y++) {
        for (let a = 0; a <= 2 * R; a++) {
          for (let b = 0; b <= 2 * R; b++) {
            const r = residual + options[x]![a]!.delta + options[y]![b]!.delta;
            if (Math.abs(r) < Math.abs(best.r)) best = { r, x, y, a, b };
          }
        }
      }
    }
    if (best.x >= 0) {
      eff[fine[best.x]!] = options[best.x]![best.a]!.bp;
      eff[fine[best.y]!] = options[best.y]![best.b]!.bp;
    }
  }
  return result(null, eff);
}
