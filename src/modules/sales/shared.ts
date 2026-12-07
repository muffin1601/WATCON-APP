import { z } from "zod";
import { SCALE, divRound, fromUnits, toUnits } from "@/lib/money";
import { dateString, uuid } from "@/lib/validations/common";

export const optDate = z.union([dateString, z.literal(""), z.null()]).optional().transform((v) => (v ? v : null));
export const optId = uuid.optional().nullable().or(z.literal("")).transform((v) => (v ? v : null));

/** RA bills that count as certified (their certified quantity is final). */
export const RA_CERTIFIED = ["CLIENT_CERTIFIED", "INVOICED", "PARTIALLY_PAID", "PAID"] as const;

/** rate × (1 − discount%) at 4 dp: the net unit rate a running bill or invoice line is charged at. */
export function netRate(rate: string, discountPct: string) {
  const r = toUnits(rate, SCALE.rate);
  const d = toUnits(discountPct || "0", SCALE.pct);
  const hundred = toUnits("100", SCALE.pct);
  return fromUnits(divRound(r * (hundred - d), hundred), SCALE.rate, { trim: true });
}
