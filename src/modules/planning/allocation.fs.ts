import "server-only";
import { FieldValue, type DocumentData, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { ValidationError } from "@/lib/errors";
import { COL } from "@/lib/firebase/paths";
import { col, nowTs, ref } from "@/lib/firebase/store";
import { dec, enc, itemBrandsById, reqBrandIds } from "@/modules/commercial/core.fs";
import { projectPlan } from "./service.fs";

/**
 * Line-level allocation of purchase documents to planning requirements on Firestore — the single
 * guard against double ordering (planning/allocation.ts on PostgreSQL).
 *
 * Each requirement document keeps `allocations`: { "<po|rfq>_<docId>_<lineId>": qty int }.
 *   PO line   → its quantity (a short-closed PO keeps what was accepted; a cancelled PO none)
 *   RFQ line  → the part still open on the enquiry (quantity − already on POs from it) while open
 * A PO ordered from a quotation of an enquiry raised for the same requirement TAKES OVER the
 * enquiry's open quantity (moved, not added). Σ allocations ≤ required quantity, always.
 *
 * Concurrency: every requirement a document touches is READ in the document's transaction, so two
 * people ordering the same shortage serialise; the loser is retried and re-checks against the
 * winner's allocation (and against the fresh plan for the "actual shortage" cap).
 */

type ReqState = { ref: DocumentReference; data: DocumentData; allocations: Record<string, number>; changed: boolean; created?: boolean };

export const allocKey = (kind: "po" | "rfq", docId: string, lineId: string) => `${kind}_${docId}_${lineId}`;
const sum = (m: Record<string, number>) => Object.values(m).reduce((a, b) => a + (b ?? 0), 0);

export class Allocations {
  readonly reqs = new Map<string, ReqState>();
  private byProject = new Map<string, Map<string, string>>();
  constructor(
    private readonly tx: Transaction,
    readonly orgId: string,
  ) {}

  /** READ: loads (and locks) requirement documents. */
  async load(ids: (string | null | undefined)[]): Promise<void> {
    const want = [...new Set(ids.filter((x): x is string => !!x && !this.reqs.has(x)))];
    if (!want.length) return;
    const snaps = await this.tx.getAll(...want.map((id) => ref(this.orgId, COL.requirements, id)));
    for (const s of snaps) if (s.exists) this.reqs.set(s.id, { ref: s.ref, data: s.data()!, allocations: { ...((s.get("allocations") ?? {}) as Record<string, number>) }, changed: false });
  }

  /**
   * READ: requirement id per item–brand of a project (one query, locked). A project requirement covers every brand
   * allowed for its item, so each of those brands maps to it; the item's current requirement wins over an older
   * per-brand one that is only kept for what was already ordered.
   */
  async projectRequirements(projectId: string): Promise<Map<string, string>> {
    let m = this.byProject.get(projectId);
    if (m) return m;
    const snap = await this.tx.get(col(this.orgId, COL.requirements).where("projectId", "==", projectId));
    m = new Map();
    const rank = (d: DocumentData) => (d.perItem ? 2 : 0) + (d.status === "OPEN" ? 1 : 0);
    const best = new Map<string, number>();
    for (const d of snap.docs) {
      for (const b of reqBrandIds(d.data())) {
        if ((best.get(b) ?? -1) >= rank(d.data())) continue;
        best.set(b, rank(d.data()));
        m.set(b, d.id);
      }
      if (!this.reqs.has(d.id)) this.reqs.set(d.id, { ref: d.ref, data: d.data(), allocations: { ...((d.get("allocations") ?? {}) as Record<string, number>) }, changed: false });
    }
    this.byProject.set(projectId, m);
    return m;
  }

  get(id: string) {
    return this.reqs.get(id);
  }
  /**
   * A requirement this transaction creates (general stock from planning) or whose quantity it raises:
   * the guard then works on the new figures. `created` docs are written in full by `commit()`.
   */
  seed(id: string, data: DocumentData, created: boolean) {
    const cur = this.reqs.get(id);
    this.reqs.set(id, { ref: ref(this.orgId, COL.requirements, id), data, allocations: cur?.allocations ?? { ...((data.allocations ?? {}) as Record<string, number>) }, changed: true, created: created || cur?.created });
  }
  set(reqId: string, key: string, qty: number) {
    const r = this.reqs.get(reqId);
    if (!r) return;
    if (qty > 0) r.allocations[key] = qty;
    else delete r.allocations[key];
    r.changed = true;
  }
  /** Removes every entry of a document (prefix "<kind>_<docId>_") from the loaded requirements. */
  removeDoc(kind: "po" | "rfq", docId: string) {
    const prefix = `${kind}_${docId}_`;
    for (const r of this.reqs.values()) {
      for (const key of Object.keys(r.allocations)) {
        if (key.startsWith(prefix)) {
          delete r.allocations[key];
          r.changed = true;
        }
      }
    }
  }
  ownOf(reqId: string, kind: "po" | "rfq", docId: string) {
    const prefix = `${kind}_${docId}_`;
    return Object.entries(this.reqs.get(reqId)?.allocations ?? {}).reduce((a, [key, v]) => (key.startsWith(prefix) ? a + v : a), 0);
  }

  /** WRITE: rewrites the allocations map of every changed requirement. */
  commit() {
    const now = nowTs();
    for (const r of this.reqs.values()) {
      if (!r.changed) continue;
      if (r.created) this.tx.set(r.ref, { ...r.data, allocations: r.allocations, updatedAt: now, allocVersion: 1 });
      else this.tx.update(r.ref, { allocations: r.allocations, requiredQty: r.data.requiredQty, updatedAt: now, allocVersion: FieldValue.increment(1) });
    }
  }
}

export type AllocLine = {
  lineId: string;
  requirementId: string | null;
  itemBrandId: string;
  /** Decimal string. */
  quantity: string;
  /** PO line ordered from a quotation line of an enquiry line (same requirement → moves the enquiry's open qty). */
  takeOver?: { rfqId: string; rfqLineId: string; requirementId: string | null; open: number } | null;
};

/**
 * READ phase of a document's allocation (create / edit of a PO or RFQ). Auto-links project lines to the
 * project's requirement (an item not on the confirmed Sales Order is refused), validates, applies the
 * "actual shortage" cap for project documents and the Σ ≤ required guard, and records the new entries in
 * `alloc` (written by `alloc.commit()`). Mutates `lines[].requirementId`.
 */
export async function prepareDocAllocations(alloc: Allocations, doc: { kind: "po" | "rfq"; id: string; projectId: string | null; label: string; capShortage: boolean }, lines: AllocLine[]): Promise<void> {
  const names = await itemBrandsById(alloc.orgId);
  if (doc.projectId) {
    const loose = lines.filter((l) => !l.requirementId);
    if (loose.length) {
      const byIb = await alloc.projectRequirements(doc.projectId);
      for (const [i, l] of lines.entries()) {
        if (l.requirementId) continue;
        const id = byIb.get(l.itemBrandId);
        const label = names.get(l.itemBrandId)?.label ?? `Line ${i + 1}`;
        if (!id) {
          // The item is on the Sales Order but this brand is not one of the brands allowed for it.
          const itemId = names.get(l.itemBrandId)?.itemId;
          const sameItem = [...alloc.reqs.values()].find((r) => r.data.projectId === doc.projectId && r.data.perItem && r.data.status === "OPEN" && names.get(r.data.itemBrandId)?.itemId === itemId);
          if (sameItem) throw new ValidationError(`${label}: this brand is not allowed on the Sales Order. Allowed: ${reqBrandIds(sameItem.data).map((b) => names.get(b)?.brand.name ?? "").filter(Boolean).join(" / ")}. Pick one of them, or add the brand to the Sales Order line (amendment).`, { [`lines.${i}.itemBrandId`]: "Brand not allowed on the Sales Order." });
        }
        if (!id) throw new ValidationError(`${label} is not on a confirmed Sales Order of this project, so it cannot be bought for it. Add it to the Sales Order (amendment), or buy it for the warehouse without a project.`, { [`lines.${i}.itemBrandId`]: "Not on the Sales Order." });
        l.requirementId = id;
      }
    }
  }
  await alloc.load(lines.map((l) => l.requirementId));
  // Existing entries of this document (an edit) are replaced, not added.
  const ownBefore = new Map<string, number>();
  for (const id of alloc.reqs.keys()) ownBefore.set(id, alloc.ownOf(id, doc.kind, doc.id));
  alloc.removeDoc(doc.kind, doc.id);

  const added = new Map<string, number>();
  const lineOf = new Map<string, number>();
  const openLeft = new Map<string, number>();
  for (const [i, l] of lines.entries()) {
    if (!l.requirementId) continue;
    const r = alloc.get(l.requirementId);
    const label = names.get(l.itemBrandId)?.item.name ?? "item";
    if (!r) throw new ValidationError("A planning requirement linked to this document was not found.", { [`lines.${i}.requirementId`]: "Not found." });
    const itemName = names.get(r.data.itemBrandId)?.item.name ?? label;
    if (r.data.status !== "OPEN") throw new ValidationError(`The requirement for ${itemName} is closed. Reopen it in material planning first.`, { [`lines.${i}.requirementId`]: "Requirement closed." });
    if (!reqBrandIds(r.data).includes(l.itemBrandId)) throw new ValidationError(`Line ${i + 1} must be ${itemName} in one of the brands allowed for it (${reqBrandIds(r.data).map((b) => names.get(b)?.brand.name ?? "").filter(Boolean).join(" / ")}).`, { [`lines.${i}.itemBrandId`]: "Brand not allowed for the requirement." });
    if (doc.projectId && r.data.projectId !== doc.projectId) throw new ValidationError(`Line ${i + 1} (${itemName}) is planned for another project or general stock, not this project. Raise a combined order without a project instead.`, { [`lines.${i}.requirementId`]: "Different project." });
    let q = enc.qty(l.quantity);
    alloc.set(r.ref.id, allocKey(doc.kind, doc.id, l.lineId), (r.allocations[allocKey(doc.kind, doc.id, l.lineId)] ?? 0) + q);
    const t = l.takeOver;
    if (t && t.requirementId === r.ref.id) {
      const key = allocKey("rfq", t.rfqId, t.rfqLineId);
      const open = openLeft.get(key) ?? t.open;
      const moved = Math.min(open, q);
      openLeft.set(key, open - moved);
      alloc.set(r.ref.id, key, open - moved);
      q -= moved;
    }
    if (!lineOf.has(r.ref.id)) lineOf.set(r.ref.id, i);
    added.set(r.ref.id, (added.get(r.ref.id) ?? 0) + q);
  }

  // Project purchasing is limited to the ACTUAL shortage (planning "to order"), also on combined orders without a
  // project; an edit adds back the document's own earlier quantity. Re-evaluated on every transaction retry.
  if (doc.capShortage && added.size) {
    const byProject = new Map<string, string[]>();
    for (const id of added.keys()) {
      const p = alloc.get(id)!.data.projectId as string | null;
      if (p) byProject.set(p, [...(byProject.get(p) ?? []), id]);
    }
    for (const [projectId, reqIds] of byProject) {
      const plan = await projectPlan(alloc.orgId, projectId);
      for (const id of reqIds) {
        const qty = added.get(id)!;
        const row = plan.find((x) => x.requirementId === id);
        if (!row) continue;
        const allowed = enc.qty(row.toOrder) + (ownBefore.get(id) ?? 0);
        if (qty > allowed) {
          const a = dec.qty(Math.max(0, allowed));
          throw new ValidationError(`${row.item.name} (${row.project?.code ?? "project"}): only ${a} needs to be bought — the Sales Order needs ${row.requiredQty}; stock already at site, reserved, on order or usable in the warehouse covers the rest. ${doc.label} would buy more than the shortage.`, { [`lines.${lineOf.get(id) ?? 0}.quantity`]: `Max ${a} — more than the sales order still needs` });
        }
      }
    }
  }
  for (const id of new Set([...added.keys()])) {
    const r = alloc.get(id)!;
    const total = sum(r.allocations);
    const required = r.data.requiredQty ?? 0;
    if (total > required) {
      const used = total - (added.get(id) ?? 0);
      const left = Math.max(0, required - used);
      throw new ValidationError(`${names.get(r.data.itemBrandId)?.item.name ?? "Item"}: only ${dec.qty(left)} left to order — required ${dec.qty(required)}, already on enquiries or orders ${dec.qty(used)}. ${doc.label} would order it twice.`, { [`lines.${lineOf.get(id) ?? 0}.quantity`]: `Max ${dec.qty(left)} — more than the planned requirement` });
    }
  }
}
