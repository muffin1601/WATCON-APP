"use server";

import { runAction } from "@/lib/actions";
import { createPoFromPlanning, createRfqFromPlanning } from "@/modules/planning/ordering";
import { addRequirementsFromSalesOrder, getMrp, saveRequirement, setGeneralPurchaseQty, setPlanningAttributes, setRequirementStatus } from "@/modules/planning/service";
import { createPo, poAction, updatePo, type PoAction } from "./po";
import { addRfqSuppliers, convertQuotationToPo, createPosFromAward, createRfq, markRfqSupplierShared, proposeAward, recordQuotation, rfqAction, type RfqAction } from "./rfq";

const P = ["/material-planning", "/purchase-requisitions", "/rate-enquiries", "/purchase-orders", "/projects", "/site-receipts", "/approvals", "/dashboard"];
type Opts = { version: number; note?: string | null; via?: string | null };

// Material planning
/**
 * A project's Sales Order material still to buy (planning "to order"), to pre-fill a purchase order / enquiry.
 * `skipped` lists the project's other Sales Order items with why nothing is left to buy. Read-only.
 */
export async function projectPurchaseLinesAction(projectId: string) {
  return runAction(async (a) => {
    const { rows } = await getMrp(a, { projectId: String(projectId), scope: "project" });
    const mine = rows.filter((r) => r.project?.id === projectId);
    const pos = (v: string | null | undefined) => Number(v ?? 0) > 0;
    const why = (r: (typeof mine)[number]) => {
      const u = r.item.unit;
      if (!pos(r.remainingNeed)) return "already delivered to site";
      if (!pos(r.shortage)) return pos(r.incoming) ? `covered by purchase orders not yet received (${r.incoming} ${u})` : `covered by stock reserved for this project (${r.projectReserved} ${u})`;
      if (!pos(r.orderable)) return pos(r.openRfq) ? `already on an open rate enquiry (${r.openRfq} ${u}) — order it from that enquiry` : pos(r.poPipeline) ? `already on a draft / pending purchase order (${r.poPipeline} ${u})` : "already requested";
      return `free stock is available (${r.freeStock} ${u}) — reserve it for this project instead of buying`;
    };
    return {
      lines: mine.filter((r) => pos(r.toOrder)).map((r) => ({ itemBrandId: r.itemBrandId, toOrder: r.toOrder, unit: r.item.unit, rate: r.lastPurchaseRate ? String(Number(r.lastPurchaseRate)) : "", gstRate: r.gstRate ?? "18", note: r.salesOrder ? `SO ${r.salesOrder.number}` : null })),
      skipped: mine.filter((r) => !pos(r.toOrder)).map((r) => ({ itemBrandId: r.itemBrandId, label: `${r.item.name} — ${r.brand.name}`, reason: why(r) })),
    };
  });
}
export async function saveRequirementAction(input: unknown) {
  return runAction(async (a) => ({ id: (await saveRequirement(a, input)).id }), P);
}
export async function addRequirementsFromSalesOrderAction(projectId: string) {
  return runAction(async (a) => addRequirementsFromSalesOrder(a, String(projectId)), P);
}
export async function setRequirementStatusAction(id: string, status: "OPEN" | "CLOSED" | "CANCELLED") {
  return runAction(async (a) => {
    await setRequirementStatus(a, String(id), status === "OPEN" || status === "CLOSED" ? status : "CANCELLED");
  }, P);
}
export async function setPlanningAttributesAction(itemBrandId: string, input: unknown) {
  return runAction(async (a) => {
    await setPlanningAttributes(a, String(itemBrandId), input);
  }, [...P, "/items"]);
}
export async function setGeneralPurchaseQtyAction(input: unknown) {
  return runAction(async (a) => {
    await setGeneralPurchaseQty(a, input);
  }, P);
}
/** Material planning always creates a DRAFT PO: it is checked / edited on the PO page and finalized there. */
export async function createPoFromPlanningAction(input: unknown) {
  return runAction(async (a) => createPoFromPlanning(a, input), P);
}
export async function createRfqFromPlanningAction(input: unknown) {
  return runAction(async (a) => createRfqFromPlanning(a, input), P);
}

// RFQ
export async function createRfqAction(input: unknown) {
  return runAction(async (a) => ({ id: (await createRfq(a, input)).id }), P);
}
export async function rfqActionAction(id: string, action: RfqAction, opts: Opts) {
  return runAction(async (a) => {
    await rfqAction(a, String(id), action, { version: Number(opts.version), note: opts.note ?? null, via: opts.via ?? null });
  }, P);
}
export async function markRfqSupplierSharedAction(rfqId: string, partyId: string, via: string) {
  return runAction(async (a) => {
    await markRfqSupplierShared(a, String(rfqId), String(partyId), String(via));
  }, P);
}
export async function addRfqSuppliersAction(id: string, input: unknown) {
  return runAction(async (a) => addRfqSuppliers(a, String(id), input), P);
}
export async function recordQuotationAction(input: unknown) {
  return runAction(async (a) => ({ id: (await recordQuotation(a, input)).id }), P);
}
export async function proposeAwardAction(rfqId: string, input: unknown) {
  return runAction(async (a) => {
    await proposeAward(a, String(rfqId), input);
  }, P);
}
export async function convertQuotationToPoAction(input: unknown) {
  return runAction(async (a) => convertQuotationToPo(a, input), P);
}
export async function createPosFromAwardAction(rfqId: string) {
  return runAction(async (a) => createPosFromAward(a, String(rfqId)), P);
}

// Purchase orders
/** POs are always saved as drafts; Finalize is a separate step on the PO page. */
export async function createPoAction(input: unknown) {
  return runAction(async (a) => ({ id: (await createPo(a, input)).id }), P);
}
export async function updatePoAction(id: string, version: number, input: unknown) {
  return runAction(async (a) => {
    await updatePo(a, String(id), Number(version), input);
    return { id };
  }, P);
}
export async function poActionAction(id: string, action: PoAction, opts: Opts) {
  return runAction(async (a) => {
    const r = await poAction(a, String(id), action, { version: Number(opts.version), note: opts.note ?? null, via: opts.via ?? null });
    return r ?? null;
  }, P);
}
