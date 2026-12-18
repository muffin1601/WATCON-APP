import "server-only";
import type { DocumentData, Transaction } from "firebase-admin/firestore";
import { COL } from "@/lib/firebase/paths";
import { auditTx, col, deterministicUuid, nowTs, ref } from "@/lib/firebase/store";
import { DRIVING_SO, dec, itemBrandsById, lineBrandIds, reqBrandIds } from "@/modules/commercial/core.fs";

/**
 * Material requirements on Firestore (`requirements/{id}`), the planning anchor between the
 * confirmed Sales Order and purchasing.
 *
 *   organizationId, projectId | null, itemBrandId, itemId, requiredQty (qty int), requiredBy "YYYY-MM-DD" | null,
 *   priority, notes, status OPEN | CLOSED | CANCELLED, version, createdById, createdAt, updatedAt,
 *   salesOrderLineId | null, salesOrder {id, number} | null,
 *   allocations { "<docType>_<docId>_<lineId>": qty int }   — what each PO / RFQ line holds (no double ordering)
 *
 * Project requirements are one per project × ITEM: `itemBrandIds` lists every brand allowed for it on the
 * Sales Orders (any of them may be bought / reserved / sent), `itemBrandId` mirrors the first, `perItem: true`.
 * Id = deterministicUuid("requirement", org, project, "item:<itemId>"); older per-item–brand ones are converted
 * in place by the sync (their orders stay linked).
 * General-stock requirements (no project) use a random id guarded by `uniques/general_requirement_<ib>`
 * while OPEN (one open general requirement per item–brand).
 */

export const projectRequirementId = (orgId: string, projectId: string, itemBrandId: string) => deterministicUuid("requirement", orgId, projectId, itemBrandId);
/** Project requirements are per ITEM (all its allowed brands); older ones were per item–brand (above). */
export const projectItemRequirementId = (orgId: string, projectId: string, itemId: string) => deterministicUuid("requirement", orgId, projectId, `item:${itemId}`);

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
  const names = await itemBrandsById(orgId);
  const itemOf = (ib: string) => names.get(ib)?.itemId ?? `ib:${ib}`;
  // Per ITEM: Σ quantity of its material lines and the brands allowed on them (any of them may be bought).
  const agg = new Map<string, { qty: number; brands: string[]; firstLineId: string; so: { id: string; number: string }; requiredBy: string | null; numbers: Set<string> }>();
  for (const so of sos) {
    for (const l of ((so.lines ?? []) as DocumentData[]).sort((a, b) => a.lineNo - b.lineNo)) {
      if (l.kind !== "MATERIAL" || !l.itemBrandId) continue;
      const brands = lineBrandIds(l);
      const q = so.status === "CLOSED" ? (l.deliveredQty ?? 0) - (l.returnedQty ?? 0) : (l.quantity ?? 0);
      const key = itemOf(brands[0]!);
      const a = agg.get(key) ?? { qty: 0, brands: [] as string[], firstLineId: l.id, so: { id: so.id, number: so.number }, requiredBy: null, numbers: new Set<string>() };
      a.qty += Math.max(0, q);
      for (const b of brands) if (!a.brands.includes(b)) a.brands.push(b);
      if (so.deliveryDate && (!a.requiredBy || so.deliveryDate < a.requiredBy)) a.requiredBy = so.deliveryDate;
      a.numbers.add(so.number);
      agg.set(key, a);
    }
  }
  const existingSnap = await tx.get(col(orgId, COL.requirements).where("projectId", "==", projectId));
  // Existing requirements by item. Older ones were per item–brand: one of them becomes the item's requirement (so
  // its orders stay linked); any other of the same item keeps only what is already ordered on it.
  const byItem = new Map<string, (DocumentData & { id: string })[]>();
  for (const d of existingSnap.docs) {
    const r = { ...d.data(), id: d.id } as DocumentData & { id: string };
    const key = (r.itemId as string | undefined) ?? itemOf(r.itemBrandId);
    byItem.set(key, [...(byItem.get(key) ?? []), r]);
  }
  const keys = new Set([...agg.keys(), ...[...byItem.entries()].filter(([, rs]) => rs.some((r) => r.salesOrderLineId)).map(([k]) => k)]);
  const writers: (() => void)[] = [];
  const now = nowTs();
  const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  for (const key of keys) {
    const a = agg.get(key);
    const candidates = (byItem.get(key) ?? []).filter((r) => r.salesOrderLineId || r.perItem);
    const req = candidates.find((r) => r.perItem) ?? [...candidates].sort((x, y) => allocatedOf(y) - allocatedOf(x) || Number(y.status === "OPEN") - Number(x.status === "OPEN"))[0];
    for (const old of candidates) {
      if (old === req) continue;
      const kept = allocatedOf(old);
      if (kept <= 0 && old.status === "CANCELLED") continue;
      if (kept > 0 && old.requiredQty === kept && old.status === "OPEN") continue;
      writers.push(() => {
        tx.update(ref(orgId, COL.requirements, old.id), kept > 0 ? { requiredQty: kept, status: "OPEN", notes: "Older per-brand requirement — kept only for what is already ordered", version: (old.version ?? 1) + 1, updatedAt: now } : { status: "CANCELLED", notes: "Merged into the item's requirement (all allowed brands)", version: (old.version ?? 1) + 1, updatedAt: now });
        auditTx(tx, { organizationId: orgId, actorId, action: "requirement.so_sync", entityType: "material_requirement", entityId: old.id, projectId, summary: kept > 0 ? `Older per-brand requirement kept at what is ordered (${dec.qty(kept)})` : "Per-brand requirement merged into the item's requirement" });
      });
    }
    const allocated = allocatedOf(req);
    const target = Math.max(a?.qty ?? 0, allocated);
    const brands = a?.brands.length ? a.brands : reqBrandIds(req);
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
      if (target === req.requiredQty && req.status === "OPEN" && req.salesOrderLineId && req.perItem && sameList(reqBrandIds(req), brands)) continue;
      writers.push(() => {
        tx.update(ref(orgId, COL.requirements, req.id), {
          requiredQty: target,
          status: "OPEN",
          itemBrandId: brands[0] ?? req.itemBrandId,
          itemBrandIds: brands,
          itemId: req.itemId ?? (brands[0] ? (names.get(brands[0])?.itemId ?? null) : null),
          perItem: true,
          salesOrderLineId: req.salesOrderLineId ?? a?.firstLineId ?? null,
          salesOrder: req.salesOrder ?? a?.so ?? null,
          requiredBy: req.requiredBy ?? a?.requiredBy ?? null,
          notes: note,
          version: (req.version ?? 1) + 1,
          updatedAt: now,
        });
        if (target !== req.requiredQty) auditTx(tx, { organizationId: orgId, actorId, action: "requirement.so_sync", entityType: "material_requirement", entityId: req.id, projectId, summary: `Requirement set to ${dec.qty(target)} from sales orders (was ${dec.qty(req.requiredQty)})` });
      });
    } else if (a && target > 0) {
      const itemId = names.get(a.brands[0]!)?.itemId ?? null;
      const id = projectItemRequirementId(orgId, projectId, itemId ?? a.brands[0]!);
      writers.push(() => {
        tx.create(ref(orgId, COL.requirements, id), { organizationId: orgId, projectId, itemBrandId: a.brands[0], itemBrandIds: a.brands, perItem: true, itemId, requiredQty: target, requiredBy: a.requiredBy, priority: "MEDIUM", notes: note, status: "OPEN", version: 1, salesOrderLineId: a.firstLineId, salesOrder: a.so, allocations: {}, createdById: actorId, createdAt: now, updatedAt: now });
        auditTx(tx, { organizationId: orgId, actorId, action: "requirement.so_sync", entityType: "material_requirement", entityId: id, projectId, summary: `Requirement of ${dec.qty(target)} created from sales orders` });
      });
    }
  }
  return () => writers.forEach((w) => w());
}
