import "server-only";
import { ConflictError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { COL } from "@/lib/firebase/paths";
import { auditTx, claimUnique, col, newId, nowTs } from "@/lib/firebase/store";
import { addQty, cmpQty } from "@/lib/money";
import type { Actor } from "@/lib/permissions/definitions";
import { parseInput, requirePermission } from "@/modules/commercial/core";
import { assertProjectUsableFs, dec, enc, itemBrandsById } from "@/modules/commercial/core.fs";
import { buildPoFs, docNumbers, preparePoCreate, PoTxContext } from "@/modules/procurement/po.fs";
import { poSchema } from "@/modules/procurement/po.shared";
import { createRfqWith } from "@/modules/procurement/rfq.fs";
import { startOfToday } from "@/modules/tasks/rules";
import type { Api } from "./ordering.types";
import { planPoSchema, planRfqSchema } from "./ordering.shared";
import { allocatedOf } from "./requirements.fs";
import { getMrp } from "./service.fs";
import type { MrpRow } from "./service.types";

/**
 * Ordering straight from material planning on Firestore (ordering.ts): one PO or rate enquiry for
 * any mix of project requirements and general stock, each line keeping its own requirement. Quantities
 * are checked against the current plan, then again by the allocation guard inside the transaction.
 */

type PlanLine = ReturnType<typeof planPoSchema.parse>["lines"][number];
type Prepared = { line: PlanLine; row: MrpRow };

async function prepare(actor: Actor, lines: PlanLine[]): Promise<{ items: Prepared[]; projectId: string | null; label: string }> {
  const plan = await getMrp(actor, { scope: "all", view: "open" });
  const byReq = new Map(plan.rows.filter((r) => r.requirementId).map((r) => [r.requirementId!, r]));
  const generalByIb = new Map(plan.rows.filter((r) => r.scope === "GENERAL").map((r) => [r.itemBrandId, r]));
  // One requirement may be ordered in several of its allowed brands (e.g. 4 of one, 2 of another), once per brand;
  // together they stay within what still needs ordering.
  const seen = new Set<string>();
  const perRow = new Map<string, string>();
  const items = lines.map((line, i) => {
    const row = line.requirementId ? byReq.get(line.requirementId) : generalByIb.get(line.itemBrandId);
    if (!row) throw new ValidationError(`Line ${i + 1} is no longer in material planning (or not visible to you). Reload the page.`, { [`lines.${i}.requirementId`]: "Not found." });
    if (!row.itemBrandIds.includes(line.itemBrandId)) throw new ValidationError(`${row.item.name}: choose one of the brands allowed for it (${row.brands.map((b) => b.name).join(" / ")}).`, { [`lines.${i}.itemBrandId`]: "Brand not allowed." });
    if (seen.has(`${row.rowKey}|${line.itemBrandId}`)) throw new ValidationError(`${row.item.name} in the same brand is selected twice. Combine the quantities on one line.`, { [`lines.${i}.quantity`]: "Duplicate line." });
    seen.add(`${row.rowKey}|${line.itemBrandId}`);
    const together = addQty(perRow.get(row.rowKey) ?? "0", line.quantity);
    perRow.set(row.rowKey, together);
    if (row.scope === "PROJECT" && row.maxOrderQty !== null && cmpQty(together, row.maxOrderQty) > 0) throw new ValidationError(`${row.item.name} (${row.project!.code}): only ${row.maxOrderQty} ${row.item.unit} still needs ordering — the rest is in stock reserved, on orders, requisitions or enquiries.`, { [`lines.${i}.quantity`]: `Maximum ${row.maxOrderQty}.` });
    return { line, row };
  });
  const projects = [...new Set(items.map((x) => x.row.project?.id ?? null))];
  for (const p of projects) if (p) await assertProjectUsableFs(actor, p);
  const single = projects.length === 1 && projects[0] !== null ? projects[0] : null;
  const codes = [...new Set(items.map((x) => x.row.project?.code ?? "General stock"))];
  return { items, projectId: single, label: codes.join(", ") };
}

/**
 * READ phase: general-stock lines are allocated to the item–brand's OPEN general requirement (created when
 * missing, guarded one-per-item–brand). Its quantity is raised to cover what is ordered now. Returns writes.
 */
async function ensureGeneral(ctx: PoTxContext, actor: Actor, items: { itemBrandId: string; quantity: number; setRequirementId: (id: string) => void }[]): Promise<() => void> {
  const { tx, orgId } = ctx;
  const names = await itemBrandsById(orgId);
  const writes: (() => void)[] = [];
  const now = nowTs();
  for (const it of items) {
    const found = await tx.get(col(orgId, COL.requirements).where("projectId", "==", null).where("itemBrandId", "==", it.itemBrandId).where("status", "==", "OPEN").limit(1));
    const existing = found.docs[0];
    const ib = names.get(it.itemBrandId)!;
    if (existing) {
      const cur = ctx.alloc.get(existing.id)?.data ?? existing.data();
      const used = allocatedOf(ctx.alloc.get(existing.id) ? { allocations: ctx.alloc.get(existing.id)!.allocations } : cur);
      const need = Math.max(cur.requiredQty ?? 0, used + it.quantity);
      ctx.alloc.seed(existing.id, { ...cur, requiredQty: need }, false);
      it.setRequirementId(existing.id);
    } else {
      const id = newId();
      const claim = await claimUnique(tx, orgId, "general_requirement", it.itemBrandId, id, () => new ConflictError("Someone else just ordered the same general-stock item. Reload and try again."));
      ctx.alloc.seed(id, { organizationId: orgId, projectId: null, itemBrandId: it.itemBrandId, itemId: ib.itemId, requiredQty: it.quantity, requiredBy: null, priority: "MEDIUM", notes: "General stock (from material planning)", status: "OPEN", version: 1, salesOrderLineId: null, salesOrder: null, allocations: {}, createdById: actor.id, createdAt: now }, true);
      it.setRequirementId(id);
      writes.push(() => {
        claim();
        auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "requirement.created", entityType: "material_requirement", entityId: id, projectId: null, summary: `General-stock requirement ${dec.qty(it.quantity)} ${ib.item.unit} ${ib.item.name} (${ib.brand.name}) from planning` });
      });
    }
  }
  return () => writes.forEach((w) => w());
}

const earliest = (items: Prepared[]) => {
  const first = items.map((x) => x.row.requiredBy).filter(Boolean).sort()[0]?.slice(0, 10);
  if (!first) return null;
  const today = startOfToday().toISOString().slice(0, 10);
  return first < today ? today : first;
};
const lineNote = (row: MrpRow) => [...new Set([row.project ? `For ${row.project.code}` : "General stock", row.salesOrder ? `SO ${row.salesOrder.number}` : null, row.notes && row.scope === "GENERAL" ? row.notes.trim() : null].filter(Boolean))].join(" · ").slice(0, 300);

export const createPoFromPlanning: Api["createPoFromPlanning"] = async (actor, input) => {
  requirePermission(actor, "po.create");
  const data = parseInput(planPoSchema, input);
  const { items, projectId, label } = await prepare(actor, data.lines);
  items.forEach(({ line, row }, i) => {
    if (!line.rate && !row.lastPurchaseRate) throw new ValidationError(`Enter the rate for ${row.item.name}.`, { [`lines.${i}.rate`]: "Rate needed." });
  });
  const today = startOfToday();
  const built = await buildPoFs(
    actor,
    poSchema.parse({
      projectId,
      partyId: data.partyId,
      deliveryLocationId: data.deliveryLocationId,
      orderDate: today.toISOString().slice(0, 10),
      expectedDate: data.expectedDate ?? earliest(items),
      internalRemarks: `From material planning: ${label}`,
      lines: items.map(({ line, row }) => ({ itemBrandId: line.itemBrandId, quantity: line.quantity, rate: line.rate ?? row.lastPurchaseRate!, discountPct: "0", gstRate: row.gstRate ?? "18", requirementId: line.requirementId, description: projectId ? null : lineNote(row) })),
    }),
  );
  return adminDb().runTransaction(async (tx) => {
    const ctx = new PoTxContext(tx, actor.organizationId);
    const general = items.map((it, i) => ({ it, i })).filter(({ it }) => it.row.scope === "GENERAL");
    const commitGeneral = await ensureGeneral(ctx, actor, general.map(({ it, i }) => ({ itemBrandId: it.row.itemBrandId, quantity: enc.qty(it.line.quantity), setRequirementId: (id: string) => (built.lines[i]!.requirementId = id) })));
    const p = await preparePoCreate(ctx, actor, built);
    const nums = await docNumbers(tx, actor.organizationId, "PO", today, 1);
    nums.write();
    commitGeneral();
    ctx.commit();
    p.write(nums.numbers[0]!);
    return { id: p.id, number: nums.numbers[0]! };
  });
};

export const createRfqFromPlanning: Api["createRfqFromPlanning"] = async (actor, input) => {
  requirePermission(actor, "rfq.manage");
  const data = parseInput(planRfqSchema, input);
  const { items, projectId, label } = await prepare(actor, data.lines);
  const siteAddress = projectId ? ((await assertProjectUsableFs(actor, projectId)).siteAddress ?? null) : null;
  let commitGeneral: () => void = () => undefined;
  const rfq = await createRfqWith(
    actor,
    { projectId, title: data.title ?? `Materials for ${label}`.slice(0, 200), requiredBy: data.requiredBy ?? earliest(items), responseDue: data.responseDue, deliveryLocationId: data.deliveryLocationId, paymentTerms: data.paymentTerms, freightTerms: data.freightTerms, taxTerms: data.taxTerms, supplierIds: data.supplierIds, lines: items.map(({ line, row }) => ({ itemId: row.item.id, itemBrandId: line.itemBrandId, quantity: line.quantity, specifications: lineNote(row), requirementId: line.requirementId })), deliveryAddress: siteAddress },
    async (ctx, lines) => {
      const general = items.map((it, i) => ({ it, i })).filter(({ it }) => it.row.scope === "GENERAL");
      const writes = await ensureGeneral(ctx, actor, general.map(({ it, i }) => ({ itemBrandId: it.row.itemBrandId, quantity: enc.qty(it.line.quantity), setRequirementId: (id: string) => (lines[i]!.requirementId = id) })));
      commitGeneral = writes;
      // The general writes (guard + audit) run with the enquiry's own writes.
      ctx.onCommit(() => commitGeneral());
    },
  );
  return { id: rfq.id, number: rfq.number } as Awaited<ReturnType<Api["createRfqFromPlanning"]>>;
};
