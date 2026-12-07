import { SCALE, fromUnits, toUnits } from "@/lib/money";

/**
 * Exact money / quantity storage for Firestore.
 *
 * Firestore has no DECIMAL type and its doubles cannot hold 0.1 exactly. Every numeric
 * business value is therefore stored as a SCALED INTEGER ("minor units") — the same
 * fixed-point scales `lib/money` already uses everywhere in the app:
 *
 *   kind    scale   stored example            field suffix (convention)
 *   money   2 dp    ₹1,234.50  → 123450       amount, total, … (paise)
 *   qty     3 dp    12.5 m     → 12500        qty, onHand, … (milli-units)
 *   rate    4 dp    ₹99.1234   → 991234       rate, unitCost
 *   pct     2 dp    18%        → 1800         gstPct, retentionPct
 *
 * Integers are exact in Firestore (64-bit) and in JS up to 2^53 (≈ ₹90 lakh crore in
 * paise), they sort and range-query correctly, and `FieldValue.increment()` on integers
 * is exact — which is what makes transactional stock balances and running totals safe.
 * The app keeps exchanging decimal STRINGS at every boundary (forms, PDFs, services);
 * only this module converts to and from the stored integers.
 */
export type NumKind = keyof typeof SCALE;

function toSafe(units: bigint): number {
  if (units > BigInt(Number.MAX_SAFE_INTEGER) || units < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError("Value is too large to store exactly");
  }
  return Number(units);
}

/** Decimal string (or number) → stored integer. Extra decimals round half-up, like lib/money. */
export function encodeNum(kind: NumKind, value: string | number | null | undefined): number {
  if (typeof value === "number" && !Number.isFinite(value)) throw new RangeError("Invalid number");
  return toSafe(toUnits(value, SCALE[kind]));
}

/** Stored integer → canonical decimal string (money keeps 2 dp, qty/rate trim zeros). */
export function decodeNum(kind: NumKind, stored: unknown): string {
  if (stored === null || stored === undefined) return kind === "money" ? "0.00" : "0";
  if (typeof stored !== "number" || !Number.isSafeInteger(stored)) {
    throw new TypeError(`Corrupt ${kind} value in Firestore: expected a safe integer`);
  }
  return fromUnits(BigInt(stored), SCALE[kind], { trim: kind !== "money" });
}

/** Stored integer → BigInt units for arithmetic with lib/money helpers. */
export function storedUnits(stored: unknown): bigint {
  if (stored === null || stored === undefined) return BigInt(0);
  if (typeof stored !== "number" || !Number.isSafeInteger(stored)) throw new TypeError("Corrupt numeric value in Firestore");
  return BigInt(stored);
}

export const enc = {
  money: (v: string | number | null | undefined) => encodeNum("money", v),
  qty: (v: string | number | null | undefined) => encodeNum("qty", v),
  rate: (v: string | number | null | undefined) => encodeNum("rate", v),
  pct: (v: string | number | null | undefined) => encodeNum("pct", v),
};
export const dec = {
  money: (v: unknown) => decodeNum("money", v),
  qty: (v: unknown) => decodeNum("qty", v),
  rate: (v: unknown) => decodeNum("rate", v),
  pct: (v: unknown) => decodeNum("pct", v),
};
