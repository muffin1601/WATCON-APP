import type { SoFormValues, SoLine } from "./so-form";

type SoLike = {
  projectId: string;
  partyId: string;
  clientPoId: string | null;
  orderDate: Date;
  deliveryDate: Date | null;
  deliveryAddress: string | null;
  deliverySchedule: string | null;
  billingSchedule: string | null;
  paymentTerms: string | null;
  notes: string | null;
  lines: { id: string; clientPoLineId: string | null; itemBrandId: string | null; kind?: "MATERIAL" | "SERVICE" | "INSTALLATION"; description: string | null; hsnSac: string | null; unit: string | null; quantity: string; rate: string; discountPct: string; gstRate: string; deliveredQty: string; invoicedQty: string; installBasis?: "PERCENT" | "PER_UNIT" | null; installValue?: string | null }[];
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
    deliverySchedule: so.deliverySchedule ?? "",
    billingSchedule: so.billingSchedule ?? "",
    paymentTerms: so.paymentTerms ?? "",
    notes: so.notes ?? "",
    lines: soLines(so.lines),
  };
}

/** Stored lines → form lines. An INSTALLATION line saved from a material line folds back under that line. */
export function soLines(lines: SoLike["lines"]): SoLine[] {
  const out: SoLine[] = [];
  for (const l of lines) {
    const prev = out[out.length - 1];
    if (l.kind === "INSTALLATION" && l.installBasis && l.installValue && prev && (prev.kind ?? (prev.itemBrandId ? "MATERIAL" : "SERVICE")) === "MATERIAL" && !prev.install) {
      prev.install = { key: l.id, id: l.id, basis: l.installBasis, value: String(Number(l.installValue)) };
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
    kind: l.kind ?? null,
    description: l.description ?? "",
    hsnSac: l.hsnSac ?? "",
    unit: l.unit ?? "",
    quantity: l.quantity,
    rate: l.rate,
    discountPct: l.discountPct,
    gstRate: String(Number(l.gstRate)),
    floor: floor > 0 ? String(floor) : undefined,
    note: floor > 0 ? `Delivered ${Number(l.deliveredQty)} — quantity cannot go below ${floor}` : undefined,
  };
}
