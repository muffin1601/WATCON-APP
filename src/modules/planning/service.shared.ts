import { z } from "zod";
import { can, type Actor } from "@/lib/permissions/definitions";
import { PRIORITIES, dateString, optionalText, uuid } from "@/lib/validations/common";
import { qtyOrZero } from "@/modules/commercial/pricing";
import { quantity } from "@/modules/inventory/validation";


export const requirementSchema = z.object({
  /** Empty = general inventory (warehouse stock, no project). */
  projectId: uuid.optional().nullable().or(z.literal("")).transform((v) => (v ? v : null)),
  itemBrandId: uuid,
  requiredQty: quantity,
  requiredBy: z.union([dateString, z.literal(""), z.null()]).optional().transform((v) => (v ? v : null)),
  priority: z.enum(PRIORITIES).default("MEDIUM"),
  notes: optionalText("Notes", 500),
});

export const generalQtySchema = z.object({ itemBrandId: uuid, quantity: qtyOrZero, notes: optionalText("Notes", 500) });

export const PLAN_SCOPES = ["project", "general", "all"] as const;

export const mrpQuerySchema = z.object({
  projectId: uuid.optional().catch(undefined),
  q: z.string().trim().max(100).optional().catch(undefined),
  status: z.string().max(30).optional().catch(undefined),
  view: z.enum(["open", "all"]).catch("open").default("open"),
  /** project = project requirements (default) · general = general inventory · all = both. */
  scope: z.enum(PLAN_SCOPES).catch("project").default("project"),
});

type Key = string;
const k = (...parts: (string | null)[]) => parts.map((p) => p ?? "-").join(":");

export function planningCapabilities(actor: Actor) {
  return { canManage: can(actor, "mrp.manage"), canReserve: can(actor, "stock.reserve"), canRaisePr: can(actor, "pr.create"), canRfq: can(actor, "rfq.manage"), canPo: can(actor, "po.create"), canTransfer: can(actor, "stock.transfer"), canPlanStock: can(actor, "items.manage") };
}

const optQtyField = z.union([z.string(), z.number()]).optional().nullable().transform((v) => (v === undefined || v === null || String(v).trim() === "" ? null : String(v).trim())).pipe(z.union([z.null(), z.string().regex(/^\d{1,11}(\.\d{1,3})?$/, "Enter a quantity.")]));

export const planningAttrSchema = z.object({
  /** Minimum stock (reorder level). */
  reorderLevel: optQtyField,
  /** "Order up to" level for general inventory; omitted = unchanged. */
  targetStock: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === undefined ? undefined : v === null || String(v).trim() === "" ? null : String(v).trim())).pipe(z.union([z.undefined(), z.null(), z.string().regex(/^\d{1,11}(\.\d{1,3})?$/, "Enter a quantity.")])),
  /** Omitted = unchanged. */
  preferredSupplierId: z.union([uuid, z.literal(""), z.null()]).optional().transform((v) => (v === undefined ? undefined : v ? v : null)),
});

