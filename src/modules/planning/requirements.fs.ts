import "server-only";
import type { DocumentData, Transaction } from "firebase-admin/firestore";
import { COL } from "@/lib/firebase/paths";
import { auditTx, col, deterministicUuid, nowTs, ref } from "@/lib/firebase/store";
import { DRIVING_SO, dec, itemBrandsById } from "@/modules/commercial/core.fs";

/**
 * Material requirements on Firestore (`requirements/{id}`), the planning anchor between the
 * confirmed Sales Order and purchasing.
 *
 *   organizationId, projectId | null, itemBrandId, itemId, requiredQty (qty int), requiredBy "YYYY-MM-DD" | null,
 *   priority, notes, status OPEN | CLOSED | CANCELLED, version, createdById, createdAt, updatedAt,
 *   salesOrderLineId | null, salesOrder {id, number} | null,
 *   allocations { "<docType>_<docId>_<lineId>": qty int }   — what each PO / RFQ line holds (no double ordering)
 *
 * Project requirement id = deterministicUuid("requirement", org, project, itemBrand): one per
 * project × item–brand (replaces UNIQUE(project_id, item_brand_id)); `tx.create` can never make two.
 * General-stock requirements (no project) use a random id guarded by `uniques/general_requirement_<ib>`
 * while OPEN (one open general requirement per item–brand).
 */

export const projectRequirementId = (orgId: string, projectId: string, itemBrandId: string) => deterministicUuid("requirement", orgId, projectId, itemBrandId);

/** Σ allocations (qty int). */
export const allocatedOf = (r: DocumentData | undefined) => Object.values((r?.allocations ?? {}) as Record<string, number>).reduce((a, b) => a + (b ?? 0), 0);

/**
 * READ phase of syncRequirementsFromSo (sales-order.ts): re-derives the project's requirements from
 * its driving Sales Orders —
 *   requiredQty(item–brand) = Σ quantity of MATERIAL lines on approved / in-fulfilment orders
 *                             (closed orders count what was actually delivered),
 * never below what is already allocated to purchase documents, never deleted (CANCELLED at zero).
 * `soOverrides` = orders this same transaction changes (confirm / close / cancel / amendment), as they
 * will be after the change. Returns the WRITE-phase function.
 */
export async function prepareRequirementSync(tx: Transaction, orgId: string, actorId: string, projectId: string, opts: { soOverrides?: Map<string, DocumentData> } = {}): Promise<() => void> {
  const snap = await tx.get(col(orgId, COL.salesOrders).where("projectId", "==", projectId).where("status", "in", [...DRIVING_SO]));
  const byId = new Map<string, DocumentData>(snap.docs.map((d) => [d.id, { ...d.data(), id: d.id }]));
  for (const [id, so] of opts.soOverrides ?? []) {
    if (so.projectId !== projectId) continue;
    byId.set(id, { ...so, id });
  }
  const sos = [...byId.values()].filter((so) => (DRIVING_SO as readonly string[]).includes(so.status)).sort((a, b) => (a.createdAt?.toMillis?.() ?? 0) - (b.createdAt?.toMillis?.() ?? 0));
  const agg = new Map<string, { qty: number; firstLineId: string; so: { id: string; number: string }; requiredBy: string | null; numbers: Set<string> }>();
  for (const so of sos) {
    for (const l of ((so.lines ?? []) as DocumentData[]).sort((a, b) => a.lineNo - b.lineNo)) {
      if (l.kind !== "MATERIAL" || !l.itemBrandId) continue;
      const q = so.status === "CLOSED" ? (l.deliveredQty ?? 0) - (l.returnedQty ?? 0) : (l.quantity ?? 0);
      const a = agg.get(l.itemBrandId) ?? { qty: 0, firstLineId: l.id, so: { id: so.id, number: so.number }, requiredBy: null, numbers: new Set<string>() };
      a.qty += Math.max(0, q);
      if (so.deliveryDate && (!a.requiredBy || so.deliveryDate < a.requiredBy)) a.requiredBy = so.deliveryDate;
      a.numbers.add(so.number);
      agg.set(l.itemBrandId, a);
    }
  }
  const existingSnap = await tx.get(col(orgId, COL.requirements).where("projectId", "==", projectId));
  const existing = new Map(existingSnap.docs.map((d) => [d.get("itemBrandId") as string, { ...d.data(), id: d.id } as DocumentData & { id: string }]));
  const keys = new Set([...agg.keys(), ...[...existing.values()].filter((r) => r.salesOrderLineId).map((r) => r.itemBrandId as string)]);
  const names = await itemBrandsById(orgId);
  const writers: (() => void)[] = [];
  const now = nowTs();
  for (const ib of keys) {
    const a = agg.get(ib);
    const req = existing.get(ib);
    const allocated = allocatedOf(req);
    const target = Math.max(a?.qty ?? 0, allocated);
    const note = a ? `From sales orders: ${[...a.numbers].join(", ")}` : "No active sales order lines";
    if (req) {
      if (target <= 0) {
        if (req.status !== "CANCELLED") {
          writers.push(() => {
            tx.update(ref(orgId, COL.requirements, req.id), { status: "CANCELLED", notes: note, version: (req.version ?? 1) + 1, updatedAt: now });
            auditTx(tx, { organizationId: orgId, actorId, action: "requirement.so_sync", entityType: "material_requirement", entityId: req.id, projectId, summary: `Requirement cancelled – no active sales-order quantity (was ${dec.qty(req.requiredQty)})` });
          });
        }
        continue;
      }
      if (target === req.requiredQty && req.status === "OPEN" && req.salesOrderLineId) continue;
      writers.push(() => {
        tx.update(ref(orgId, COL.requirements, req.id), {
          requiredQty: target,
          status: "OPEN",
          salesOrderLineId: req.salesOrderLineId ?? a?.firstLineId ?? null,
          salesOrder: req.salesOrder ?? a?.so ?? null,
          requiredBy: req.requiredBy ?? a?.requiredBy ?? null,
          notes: note,
          version: (req.version ?? 1) + 1,
          updatedAt: now,
        });
        auditTx(tx, { organizationId: orgId, actorId, action: "requirement.so_sync", entityType: "material_requirement", entityId: req.id, projectId, summary: `Requirement set to ${dec.qty(target)} from sales orders (was ${dec.qty(req.requiredQty)})` });
      });
    } else if (a && target > 0) {
      const id = projectRequirementId(orgId, projectId, ib);
      const itemId = names.get(ib)?.itemId ?? null;
      writers.push(() => {
        tx.create(ref(orgId, COL.requirements, id), { organizationId: orgId, projectId, itemBrandId: ib, itemId, requiredQty: target, requiredBy: a.requiredBy, priority: "MEDIUM", notes: note, status: "OPEN", version: 1, salesOrderLineId: a.firstLineId, salesOrder: a.so, allocations: {}, createdById: actorId, createdAt: now, updatedAt: now });
        auditTx(tx, { organizationId: orgId, actorId, action: "requirement.so_sync", entityType: "material_requirement", entityId: id, projectId, summary: `Requirement of ${dec.qty(target)} created from sales orders` });
      });
    }
  }
  return () => writers.forEach((w) => w());
}
