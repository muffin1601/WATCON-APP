import { BILL_TO_REGISTERED, SHIP_TO_MANUAL, type AddressSnapshot } from "@/modules/parties/addresses";
import type { ExtraDiscount } from "@/modules/sales/sales-order.shared";
import type { OrderInstall, SoFormValues, SoLine } from "./so-form";

type SoLike = {
  projectId: string;
  partyId: string;
  clientPoId: string | null;
  orderDate: Date;
  deliveryDate: Date | null;
  deliveryAddress: string | null;
  billToAddressId?: string | null;
  shipToAddressId?: string | null;
  billingMethod?: "DELIVERY" | "TERMS";
  billTo?: AddressSnapshot | null;
  shipTo?: AddressSnapshot | null;
  deliverySchedule: string | null;
  billingSchedule: string | null;
  paymentTerms: string | null;
  notes: string | null;
  extraDiscount?: ExtraDiscount | null;
  lines: { id: string; clientPoLineId: string | null; itemBrandId: string | null; kind?: "MATERIAL" | "SERVICE" | "INSTALLATION"; description: string | null; hsnSac: string | null; unit: string | null; quantity: string; rate: string; discountPct: string; itemDiscountPct?: string; gstRate: string; deliveredQty: string; invoicedQty: string; installBasis?: "PERCENT" | "PER_UNIT" | "ORDER_PERCENT" | null; installValue?: string | null; part?: string | null; allowedItemBrandIds?: string[] }[];
};

/** Form values for editing a draft order, or proposing an amendment to an approved one. */
export function soInitial(so: SoLike): SoFormValues {
  return {
    projectId: so.projectId,
    partyId: so.partyId,
    clientPoId: so.clientPoId,
    orderDate: so.orderDate.toISOString().slice(0, 10),
    deliveryDate: so.deliveryDate?.toISOString().slice(0, 10) ?? "",
    deliveryAddress: so.deliveryAddress ?? "",
    // Orders made before the address book: registered bill-to, typed delivery address (what they already show).
    billToAddressId: so.billToAddressId ?? BILL_TO_REGISTERED,
    shipToAddressId: so.shipToAddressId ?? SHIP_TO_MANUAL,
    billingMethod: so.billingMethod === "TERMS" ? "TERMS" : "DELIVERY",
    addressLabels: Object.fromEntries([so.billTo, so.shipTo].filter((a): a is AddressSnapshot => !!a?.addressId).map((a) => [a.addressId!, a.label ?? a.name])),
    deliverySchedule: so.deliverySchedule ?? "",
    billingSchedule: so.billingSchedule ?? "",
    paymentTerms: so.paymentTerms ?? "",
    notes: so.notes ?? "",
    lines: soLines(so.lines),
    orderInstall: soOrderInstall(so.lines),
    extraDiscount: so.extraDiscount ? { mode: so.extraDiscount.mode, value: String(Number(so.extraDiscount.value)) } : null,
  };
}

/** The order-level installation line (ORDER_PERCENT), shown in the form as one % field. */
export function soOrderInstall(lines: SoLike["lines"]): OrderInstall | null {
  const l = lines.find((x) => x.installBasis === "ORDER_PERCENT");
  return l ? { id: l.id, description: l.description ?? "", pct: String(Number(l.installValue ?? 0)), gstRate: String(Number(l.gstRate)), hsnSac: l.hsnSac ?? "" } : null;
}

/** Stored lines → form lines. An INSTALLATION line saved from a material line folds back under that line. */
export function soLines(lines: SoLike["lines"]): SoLine[] {
  const out: SoLine[] = [];
  for (const l of lines) {
    if (l.installBasis === "ORDER_PERCENT") continue;
    const prev = out[out.length - 1];
    if (l.kind === "INSTALLATION" && l.installBasis && l.installValue && prev && (prev.kind ?? (prev.itemBrandId ? "MATERIAL" : "SERVICE")) === "MATERIAL" && !prev.install) {
      prev.install = { key: l.id, id: l.id, basis: l.installBasis as "PERCENT" | "PER_UNIT", value: String(Number(l.installValue)) };
      continue;
    }
    out.push(toFormLine(l));
  }
  return out;
}

function toFormLine(l: SoLike["lines"][number]): SoLine {
  const floor = Number(l.deliveredQty);
  return {
    key: l.id,
    id: l.id,
    clientPoLineId: l.clientPoLineId,
    itemBrandId: l.itemBrandId,
    allowedItemBrandIds: l.allowedItemBrandIds?.length ? l.allowedItemBrandIds : l.itemBrandId ? [l.itemBrandId] : [],
    kind: l.kind ?? null,
    description: l.description ?? "",
    part: l.part ?? "",
    hsnSac: l.hsnSac ?? "",
    unit: l.unit ?? "",
    quantity: l.quantity,
    rate: l.rate,
    // The form edits the line's own discount; the extra discount on the order is applied on top when saving.
    discountPct: String(Number(l.itemDiscountPct ?? l.discountPct)),
    gstRate: String(Number(l.gstRate)),
    floor: floor > 0 ? String(floor) : undefined,
    note: floor > 0 ? `Delivered ${Number(l.deliveredQty)} — quantity cannot go below ${floor}` : undefined,
  };
}
