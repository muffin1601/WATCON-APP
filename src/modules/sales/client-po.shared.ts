import { z } from "zod";
import { GST_STATES } from "@/lib/gst";
import { cmpQty } from "@/lib/money";
import { dateString, optionalText, text, uuid } from "@/lib/validations/common";
import { gstRateField, optMoney, optPct, projectIdField, qtyField, rateField } from "@/modules/commercial/pricing";
import type { Api } from "./client-po.types";
import { optDate, optId } from "./shared";

const optPctNull = z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === null || v === undefined || String(v).trim() === "" ? null : String(v).trim())).pipe(z.union([z.null(), z.string().regex(/^\d{1,3}(\.\d{1,2})?$/, "Percent: up to 2 decimals.").refine((v) => Number(v) <= 100, "Must be 100 or less.")]));
const optMoneyNull = z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === null || v === undefined || String(v).trim() === "" ? null : String(v).trim())).pipe(z.union([z.null(), z.string().regex(/^\d{1,14}(\.\d{1,2})?$/, "Amount: up to 2 decimals.")]));

const cpoLineSchema = z.object({
  id: optId,
  boqRef: optionalText("BOQ ref", 40),
  /** Item name on the first line, then its specs (multi-line). */
  description: text("Description", 1500),
  /** Catalogue item (optional) and the brands allowed for it — carried into sales orders made from this contract. */
  itemId: optId,
  allowedItemBrandIds: z.array(uuid).max(30, "Up to 30 brands per line.").optional(),
  hsnSac: optionalText("HSN/SAC", 10),
  unit: text("Unit", 20),
  quantity: qtyField,
  rate: rateField,
  discountPct: optPct,
  gstRate: gstRateField,
});

const milestoneSchema = z.object({ id: optId, name: text("Milestone", 200), percent: optPctNull, amount: optMoneyNull, dueDate: optDate });

export const cpoSchema = z.object({
  projectId: projectIdField,
  partyId: uuid,
  clientPoNumber: text("Client PO number", 60),
  poDate: dateString,
  startDate: optDate,
  endDate: optDate,
  scope: optionalText("Scope", 5000),
  paymentTerms: optionalText("Payment terms", 500),
  deliveryTerms: optionalText("Delivery terms", 500),
  retentionPct: optPct,
  advanceAmount: optMoney,
  advanceRecoveryPct: optPct,
  placeOfSupply: z.union([z.string(), z.null()]).optional().transform((v) => (v ? v : null)).refine((v) => v === null || v in GST_STATES, "Choose a valid state."),
  notes: optionalText("Notes", 2000),
  lines: z.array(cpoLineSchema).min(1, "Add at least one line.").max(500),
  milestones: z.array(milestoneSchema).max(50).optional().default([]),
});

export const listQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  status: z.string().max(30).optional().catch(undefined),
  projectId: uuid.optional().catch(undefined),
  partyId: uuid.optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(200).catch(20).default(20),
});

/** Edit form values for an existing client PO. */
export function cpoFormValues(cpo: Awaited<ReturnType<Api["getClientPo"]>>["cpo"]) {
  return {
    projectId: cpo.projectId,
    partyId: cpo.partyId,
    clientPoNumber: cpo.clientPoNumber,
    poDate: cpo.poDate.toISOString().slice(0, 10),
    startDate: cpo.startDate?.toISOString().slice(0, 10) ?? "",
    endDate: cpo.endDate?.toISOString().slice(0, 10) ?? "",
    scope: cpo.scope ?? "",
    paymentTerms: cpo.paymentTerms ?? "",
    deliveryTerms: cpo.deliveryTerms ?? "",
    retentionPct: cpo.retentionPct === "0.00" ? "" : String(Number(cpo.retentionPct)),
    advanceAmount: cpo.advanceAmount === "0.00" ? "" : cpo.advanceAmount,
    advanceRecoveryPct: cpo.advanceRecoveryPct === "0.00" ? "" : String(Number(cpo.advanceRecoveryPct)),
    placeOfSupply: cpo.placeOfSupply,
    notes: cpo.notes ?? "",
    lines: cpo.lines.map((l) => ({ key: l.id, id: l.id, description: l.description, hsnSac: l.hsnSac ?? "", unit: l.unit, quantity: l.quantity, rate: l.rate, discountPct: String(Number(l.discountPct)), gstRate: String(Number(l.gstRate)), itemId: l.itemId, allowedItemBrandIds: l.allowedItemBrandIds, links: { boqRef: l.boqRef, itemId: l.itemId }, note: cmpQty(l.progress.ordered, "0") > 0 || cmpQty(l.progress.certified, "0") > 0 ? `Ordered ${l.progress.ordered} · certified ${l.progress.certified}` : undefined })),
    milestones: cpo.milestones.map((m) => ({ key: m.id, id: m.id, name: m.name, percent: m.percent ? String(Number(m.percent)) : "", amount: m.percent ? "" : (m.amount ?? ""), dueDate: m.dueDate?.toISOString().slice(0, 10) ?? "" })),
  };
}
