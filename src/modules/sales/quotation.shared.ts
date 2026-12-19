import { z } from "zod";
import { env } from "@/lib/env";
import { dateString, optionalText, text, uuid } from "@/lib/validations/common";
import { dec2, dec3, dec4 } from "@/modules/commercial/core";
import { milestonesSchema, type MilestoneInput } from "@/modules/commercial/payment-terms";
import { gstRateField, optPct, projectIdField, qtyField, rateField } from "@/modules/commercial/pricing";
import type { Api } from "./quotation.types";
import type { DisplayStatus } from "./quotation.types";
import { todayString } from "@/modules/inventory/serialize";
import { optDate } from "./shared";

type ScopedQuotation = Awaited<ReturnType<Api["loadQuotationScoped"]>>;

const lineSchema = z.object({
  itemBrandId: uuid.optional().nullable().or(z.literal("")).transform((v) => (v ? v : null)),
  /** Brands allowed on the line (item–brand ids of ONE item); the server fills `brand` with their names. */
  allowedItemBrandIds: z.array(uuid).max(30, "Up to 30 brands per line.").optional(),
  /** Item name on the first line, then its specs (multi-line). */
  description: text("Description", 1500, 1),
  /** Typed brand for lines that are not catalogue items (catalogue lines take their ticked brands). */
  brand: optionalText("Brand", 300),
  hsnSac: optionalText("HSN/SAC", 10),
  unit: text("Unit", 20, 1),
  quantity: qtyField,
  rate: rateField,
  discountPct: optPct,
  gstRate: gstRateField,
});

export const quotationSchema = z.object({
  projectId: projectIdField,
  partyId: uuid,
  subject: optionalText("Subject", 200),
  quoteDate: dateString,
  validUntil: optDate,
  deliveryTerms: optionalText("Delivery terms", 1000),
  paymentTermsText: optionalText("Additional payment terms", 1000),
  terms: optionalText("Terms & conditions", 5000),
  notes: optionalText("Notes", 2000),
  lines: z.array(lineSchema).min(1, "Add at least one item or service.").max(300),
  milestones: milestonesSchema.min(1, "Add at least one payment milestone."),
});

/** Values in the shape of `quotationSchema` (used for edit forms and duplication). */
export function formValues(q: ScopedQuotation) {
  return {
    projectId: q.projectId,
    partyId: q.partyId,
    subject: q.subject,
    quoteDate: q.quoteDate.toISOString().slice(0, 10),
    validUntil: q.validUntil?.toISOString().slice(0, 10) ?? null,
    deliveryTerms: q.deliveryTerms,
    paymentTermsText: q.paymentTermsText,
    terms: q.terms,
    notes: q.notes,
    lines: q.lines.sort((a, b) => a.lineNo - b.lineNo).map((l) => ({ itemBrandId: l.itemBrandId, allowedItemBrandIds: l.allowedItemBrandIds, description: l.description, brand: l.brand, hsnSac: l.hsnSac, unit: l.unit, quantity: dec3(l.quantity), rate: dec4(l.rate), discountPct: dec2(l.discountPct), gstRate: dec2(l.gstRate) })),
    milestones: q.milestones.map((m) => ({ label: m.label, basis: m.basis as "PERCENT" | "AMOUNT", value: m.basis === "AMOUNT" ? dec2(m.amount) : (m.percent?.toFixed(4).replace(/\.?0+$/, "") ?? "0"), trigger: m.trigger as MilestoneInput["trigger"], dueDate: m.dueDate?.toISOString().slice(0, 10) ?? null, days: m.days, note: m.note, scope: ((m as { scope?: string }).scope === "TOTAL" ? "TOTAL" : "PER_ITEM") as MilestoneInput["scope"] })),
  };
}

export function quotationLink(token: string) {
  return `${env().APP_URL.replace(/\/$/, "")}/client-quote/${token}`;
}

const isExpired = (q: { validUntil: Date | null }) => !!q.validUntil && q.validUntil.toISOString().slice(0, 10) < todayString();

export function displayStatus(q: { status: string; viewedAt: Date | null; validUntil: Date | null }): DisplayStatus {
  if (["APPROVED", "SENT"].includes(q.status) && isExpired(q)) return "EXPIRED";
  if (q.status === "SENT" && q.viewedAt) return "VIEWED";
  return q.status as DisplayStatus;
}
