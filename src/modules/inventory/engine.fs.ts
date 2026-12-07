import "server-only";
import { FieldValue, type DocumentData, type DocumentReference, type DocumentSnapshot, type Transaction } from "firebase-admin/firestore";
import { formatCode } from "@/lib/codes";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { dec, enc } from "@/lib/firebase/numbers";
import { COL, ids } from "@/lib/firebase/paths";
import { auditTx, col, deterministicUuid, newId, nowTs, ref, touch } from "@/lib/firebase/store";
import { fmtQty } from "@/lib/money";
import { itemBrandsById, locationsById, writePmDelta, type ItemBrandView, type LocationView, type PmDelta } from "@/modules/commercial/core.fs";
import { RESERVATION_EXEMPT_TYPES, movementDateError, type StockDirection, type StockTxnType } from "./rules";

/**
 * Firestore stock engine — the ONLY code that changes stock on Firestore (same contract as
 * the former SQL engine). One authoritative ledger + one balance document per item–brand per
 * location, always changed together in the caller's transaction.
 *
 *   stockBalances/{itemBrandId}__{locationId}
 *     onHand          qty int (×1000), never negative
 *     reserved        Σ open quantity of ACTIVE reservations at this location
 *     reservedBy      { projectId: open qty } — "reserved for other projects" without a query
 *     lastTxnDate     "YYYY-MM-DD" of the latest movement (rule S3: postings stay in date order)
 *   stockMovements/{deterministicUuid(org, idempotencyKey)}   immutable ledger entry
 *   stockReservations/{id}                                     one reservation (ACTIVE / RELEASED / FULFILLED)
 *   projectMaterial/{projectId}__{itemBrandId}                 site flows by effective type (read model)
 *
 * WHY IT IS SAFE UNDER CONCURRENCY
 *   - Reads come first (`prepare`), writes last (`commit`). Every balance an operation touches is
 *     READ in the transaction, so Firestore locks it: two employees issuing, reserving or receiving
 *     the same item at the same location serialise — the second transaction is retried and sees the
 *     first one's balance, so stock never goes negative and reserved stock is never promised twice.
 *   - Reservations live on the SAME balance document as the stock, so "free = onHand − reserved"
 *     is always evaluated on one locked document.
 *   - The movement id is derived from the idempotency key and written with `create()`: posting the
 *     same receipt line, challan leg or manual entry twice is impossible (the second create fails
 *     and the whole transaction — balance included — rolls back).
 *   - Movement codes (STX-000001) come from one counter read in the same transaction.
 *
 * Usage (inside `adminDb().runTransaction`):
 *   const stock = new StockPosting(tx, orgId, actorId, today);
 *   stock.move({...}); stock.reserve({...}); stock.release(id);   // queue, in order
 *   ...caller's other reads...
 *   const result = await stock.prepare();     // all engine reads + in-memory validation
 *   ...caller's writes...
 *   stock.commit();                           // all engine writes
 */

export type FsMove = {
  itemBrandId: string;
  locationId: string;
  projectId?: string | null;
  type: StockTxnType;
  direction: StockDirection;
  /** Decimal string, > 0. */
  quantity: string;
  /** Business date (UTC midnight). */
  txnDate: Date;
  reference?: string | null;
  remarks?: string | null;
  reason?: string | null;
  unitCost?: string | null;
  idempotencyKey: string;
  sourceType?: string | null;
  sourceId?: string | null;
  /** Reversal entries: the original movement (its type drives the read-model flows). */
  reversalOf?: { id: string; type: StockTxnType } | null;
};

export type FsReserve = { projectId: string; soId?: string | null; itemBrandId: string; locationId: string; quantity: string; notes?: string | null; auto?: boolean; id?: string };

export type PostedMovement = { id: string; code: string; itemBrandId: string; locationId: string; type: StockTxnType; direction: StockDirection; quantity: string; balanceAfter: string; txnDate: Date };

/** A repeated idempotency key (the movement already exists). */
export class DuplicatePostingError extends ConflictError {
  constructor(readonly movementId: string, readonly existing: DocumentData) {
    super("This stock entry was already posted.");
    this.name = "DuplicatePostingError";
  }
}

type Op = { kind: "move"; m: FsMove } | { kind: "reserve"; r: FsReserve } | { kind: "release"; id: string; note?: string | null; by?: "manual" | "system" };

type BalState = { exists: boolean; createdAt: unknown; onHand: number; reserved: number; reservedBy: Record<string, number>; lastTxnDate: string | null; touched: boolean };
type ResState = { ref: DocumentReference; data: DocumentData; open: number; changed: boolean; created: boolean };

const Z = 0;
const toQ = (s: string) => enc.qty(s);
const balKey = (ib: string, loc: string) => ids.stockBalance(ib, loc);
export const movementIdFor = (orgId: string, idempotencyKey: string) => deterministicUuid("stock-movement", orgId, idempotencyKey);
export const balanceRef = (orgId: string, itemBrandId: string, locationId: string) => ref(orgId, COL.stockBalances, balKey(itemBrandId, locationId));
const dayOf = (d: Date) => d.toISOString().slice(0, 10);

export class StockPosting {
  private ops: Op[] = [];
  private prepared = false;
  private committed = false;
  private writes: (() => void)[] = [];
  readonly posted: PostedMovement[] = [];
  readonly reservationsCreated: { id: string; projectId: string; itemBrandId: string; locationId: string; quantity: string }[] = [];
  readonly reservationsReleased: { id: string; projectId: string; quantity: string }[] = [];
  /** projectMaterial deltas this posting writes (`${projectId}__${itemBrandId}` → delta). */
  readonly flows = new Map<string, PmDelta>();
  /** Item–brand / location master views (filled by prepare; handy for callers' messages). */
  ibs = new Map<string, ItemBrandView>();
  locs = new Map<string, LocationView>();

  constructor(
    private readonly tx: Transaction,
    readonly orgId: string,
    readonly actorId: string,
    readonly today: Date,
  ) {}

  get isEmpty() {
    return this.ops.length === 0;
  }

  move(m: FsMove): this {
    if (this.prepared) throw new Error("StockPosting already prepared");
    this.ops.push({ kind: "move", m });
    return this;
  }
  reserve(r: FsReserve): this {
    if (this.prepared) throw new Error("StockPosting already prepared");
    this.ops.push({ kind: "reserve", r });
    return this;
  }
  release(reservationId: string, note?: string | null, by: "manual" | "system" = "manual"): this {
    if (this.prepared) throw new Error("StockPosting already prepared");
    this.ops.push({ kind: "release", id: reservationId, note, by });
    return this;
  }

  /** READ PHASE — every engine read, then validation and the in-memory result. Throws before any write. */
  async prepare(): Promise<this> {
    if (this.prepared) return this;
    this.prepared = true;
    if (!this.ops.length) return this;
    const { tx, orgId } = this;
    [this.ibs, this.locs] = await Promise.all([itemBrandsById(orgId), locationsById(orgId)]);

    const moves = this.ops.filter((o): o is Extract<Op, { kind: "move" }> => o.kind === "move").map((o) => o.m);
    const reserves = this.ops.filter((o): o is Extract<Op, { kind: "reserve" }> => o.kind === "reserve").map((o) => o.r);
    const releaseIds = this.ops.filter((o): o is Extract<Op, { kind: "release" }> => o.kind === "release").map((o) => o.id);

    for (const m of moves) {
      if (toQ(m.quantity) <= Z) throw new ValidationError("Quantity must be greater than zero.");
      if (!this.ibs.has(m.itemBrandId)) throw new NotFoundError("Stock item");
      if (!this.locs.has(m.locationId)) throw new NotFoundError("Stock location");
    }
    for (const r of reserves) {
      if (toQ(r.quantity) <= Z) throw new ValidationError("Quantity must be greater than zero.");
      if (!this.ibs.has(r.itemBrandId)) throw new NotFoundError("Stock item");
      if (!this.locs.has(r.locationId)) throw new NotFoundError("Location");
    }

    // 1. Releases first (their balance must be locked too).
    const releaseSnaps = releaseIds.length ? await tx.getAll(...releaseIds.map((id) => ref(orgId, COL.stockReservations, id))) : [];
    const res = new Map<string, ResState>();
    for (const s of releaseSnaps) {
      if (!s.exists) throw new NotFoundError("Reservation");
      const d = s.data()!;
      res.set(s.id, { ref: s.ref, data: d, open: (d.quantity ?? 0) - (d.issuedQty ?? 0), changed: false, created: false });
    }

    // 2. Balances (locked).
    const keys = new Map<string, { ib: string; loc: string }>();
    for (const m of moves) keys.set(balKey(m.itemBrandId, m.locationId), { ib: m.itemBrandId, loc: m.locationId });
    for (const r of reserves) keys.set(balKey(r.itemBrandId, r.locationId), { ib: r.itemBrandId, loc: r.locationId });
    for (const r of res.values()) keys.set(balKey(r.data.itemBrandId, r.data.locationId), { ib: r.data.itemBrandId, loc: r.data.locationId });
    const keyList = [...keys.keys()];
    const balSnaps = await tx.getAll(...keyList.map((k) => ref(orgId, COL.stockBalances, k)));
    const bal = new Map<string, BalState>();
    keyList.forEach((k, i) => {
      const d = balSnaps[i]!.data();
      bal.set(k, { exists: !!d, createdAt: d?.createdAt ?? null, onHand: d?.onHand ?? 0, reserved: d?.reserved ?? 0, reservedBy: { ...(d?.reservedBy ?? {}) }, lastTxnDate: d?.lastTxnDate ?? null, touched: false });
    });

    // 3. Idempotency: the movement documents must not exist yet.
    const moveIds = moves.map((m) => movementIdFor(orgId, m.idempotencyKey));
    if (new Set(moveIds).size !== moveIds.length) throw new Error("Duplicate idempotency key inside one posting");
    const existing: DocumentSnapshot[] = moveIds.length ? await tx.getAll(...moveIds.map((id) => ref(orgId, COL.stockMovements, id))) : [];
    existing.forEach((s, i) => {
      if (s.exists) throw new DuplicatePostingError(moveIds[i]!, s.data()!);
    });

    // 4. Own reservations that an issue for a project consumes (FIFO), locked.
    const fulfilKeys = new Map<string, { ib: string; loc: string; project: string }>();
    for (const m of moves) if (m.direction === "OUT" && m.projectId && !RESERVATION_EXEMPT_TYPES.includes(m.type)) fulfilKeys.set(`${m.itemBrandId}|${m.locationId}|${m.projectId}`, { ib: m.itemBrandId, loc: m.locationId, project: m.projectId });
    const own = new Map<string, ResState[]>();
    for (const [k, f] of fulfilKeys) {
      const snap = await tx.get(col(orgId, COL.stockReservations).where("itemBrandId", "==", f.ib).where("locationId", "==", f.loc).where("projectId", "==", f.project).where("status", "==", "ACTIVE"));
      const list = snap.docs
        .map((d) => res.get(d.id) ?? { ref: d.ref, data: d.data(), open: (d.get("quantity") ?? 0) - (d.get("issuedQty") ?? 0), changed: false, created: false })
        .sort((a, b) => (a.data.createdAt?.toMillis?.() ?? 0) - (b.data.createdAt?.toMillis?.() ?? 0));
      for (const r of list) res.set(r.ref.id, r);
      own.set(k, list);
    }

    // 5. Movement code counter (one read; codes assigned sequentially in this transaction).
    const counterRef = ref(orgId, COL.counters, "CODE_STOCK_TXN__ALL");
    let codeNo = moves.length ? (((await tx.get(counterRef)).get("value") as number | undefined) ?? 0) : 0;

    // ── Apply in order (pure, in memory) ──
    const todayStr = dayOf(this.today);
    const movementDocs: { id: string; data: Record<string, unknown> }[] = [];
    const currentDelta = new Map<string, number>();
    for (const op of this.ops) {
      if (op.kind === "release") {
        const r = res.get(op.id)!;
        if (r.data.status !== "ACTIVE") throw new ConflictError("This reservation is no longer active.");
        const b = bal.get(balKey(r.data.itemBrandId, r.data.locationId))!;
        b.reserved -= r.open;
        b.reservedBy[r.data.projectId] = (b.reservedBy[r.data.projectId] ?? 0) - r.open;
        b.touched = true;
        r.data = { ...r.data, status: "RELEASED", releasedAt: nowTs(), releasedById: this.actorId, releaseNote: op.note ?? null, releasedBy: op.by ?? "manual" };
        this.reservationsReleased.push({ id: r.ref.id, projectId: r.data.projectId, quantity: dec.qty(r.open) });
        r.open = 0;
        r.changed = true;
        continue;
      }
      if (op.kind === "reserve") {
        const r = op.r;
        const loc = this.locs.get(r.locationId)!;
        if (loc.type === "TRANSIT" || loc.type === "QUARANTINE") throw new ValidationError("Stock in transit or quarantine cannot be reserved.");
        const b = bal.get(balKey(r.itemBrandId, r.locationId))!;
        const q = toQ(r.quantity);
        const atp = b.onHand - b.reserved;
        if (atp < q) throw new ValidationError(`Only ${dec.qty(Math.max(0, atp))} is available to reserve at ${loc.name}.`, { quantity: "More than the available-to-promise quantity." });
        b.reserved += q;
        b.reservedBy[r.projectId] = (b.reservedBy[r.projectId] ?? 0) + q;
        b.touched = true;
        const id = r.id ?? newId();
        const ib = this.ibs.get(r.itemBrandId)!;
        res.set(id, { ref: ref(orgId, COL.stockReservations, id), data: { organizationId: orgId, projectId: r.projectId, soId: r.soId ?? null, itemBrandId: r.itemBrandId, itemId: ib.itemId, locationId: r.locationId, locationType: loc.type, quantity: q, issuedQty: 0, status: "ACTIVE", notes: r.notes ?? null, auto: r.auto === true, createdById: this.actorId, createdAt: nowTs(), releasedAt: null }, open: q, changed: true, created: true });
        this.reservationsCreated.push({ id, projectId: r.projectId, itemBrandId: r.itemBrandId, locationId: r.locationId, quantity: dec.qty(q) });
        continue;
      }
      const m = op.m;
      const loc = this.locs.get(m.locationId)!;
      const ib = this.ibs.get(m.itemBrandId)!;
      const b = bal.get(balKey(m.itemBrandId, m.locationId))!;
      const q = toQ(m.quantity);
      if (m.direction === "OUT") {
        if (b.onHand < q) {
          throw new ValidationError(`Insufficient stock of ${ib.label} at ${loc.name}: need ${dec.qty(q)}, available ${dec.qty(b.onHand)}.${await this.whereElse(m.itemBrandId, m.locationId)}`, { quantity: `Only ${dec.qty(b.onHand)} in stock at ${loc.name}.` });
        }
        if (!RESERVATION_EXEMPT_TYPES.includes(m.type)) {
          const others = b.reserved - (m.projectId ? (b.reservedBy[m.projectId] ?? 0) : 0);
          if (b.onHand - others < q) {
            const free = b.onHand - others;
            throw new ValidationError(`Only ${dec.qty(Math.max(0, free))} is free at ${loc.name}; ${dec.qty(others)} is reserved for other projects. Release the reservation first.`, { quantity: "Stock is reserved for another project." });
          }
        }
      } else if (loc.status !== "ACTIVE") {
        throw new ValidationError(`${loc.name} is inactive; stock cannot be received there.`);
      }
      const dateError = movementDateError(m.txnDate, this.today, b.lastTxnDate ? new Date(`${b.lastTxnDate}T00:00:00.000Z`) : null);
      if (dateError) throw new ValidationError(dateError, { txnDate: dateError });

      b.onHand += m.direction === "IN" ? q : -q;
      b.lastTxnDate = dayOf(m.txnDate) > (b.lastTxnDate ?? "") ? dayOf(m.txnDate) : b.lastTxnDate;
      b.touched = true;
      currentDelta.set(m.itemBrandId, (currentDelta.get(m.itemBrandId) ?? 0) + (m.direction === "IN" ? q : -q));

      // An issue for a project consumes that project's own reservations here first (FIFO).
      if (m.direction === "OUT" && m.projectId && !RESERVATION_EXEMPT_TYPES.includes(m.type)) {
        let left = q;
        for (const r of own.get(`${m.itemBrandId}|${m.locationId}|${m.projectId}`) ?? []) {
          if (left <= 0) break;
          if (r.data.status !== "ACTIVE" || r.open <= 0) continue;
          const take = Math.min(r.open, left);
          left -= take;
          r.open -= take;
          r.data = { ...r.data, issuedQty: (r.data.issuedQty ?? 0) + take, status: r.open <= 0 ? "FULFILLED" : "ACTIVE" };
          r.changed = true;
          b.reserved -= take;
          b.reservedBy[m.projectId] = (b.reservedBy[m.projectId] ?? 0) - take;
        }
      }

      // Read-model flows by effective type (a reversal counts against the type it reversed).
      const eff = m.reversalOf?.type ?? m.type;
      const sign = m.type === "REVERSAL" ? -1 : 1;
      if (loc.type === "SITE" && loc.projectId) this.addFlow(loc.projectId, m.itemBrandId, { site: { [eff]: sign * q } });
      else if (eff === "CLIENT_DELIVERY" && m.projectId) this.addFlow(m.projectId, m.itemBrandId, { offsiteClientDelivery: sign * q });

      codeNo += 1;
      const code = formatCode("STOCK_TXN", codeNo);
      const id = movementIdFor(orgId, m.idempotencyKey);
      movementDocs.push({
        id,
        data: {
          organizationId: orgId,
          code,
          itemBrandId: m.itemBrandId,
          itemId: ib.itemId,
          brandId: ib.brandId,
          locationId: m.locationId,
          locationType: loc.type,
          locationProjectId: loc.projectId,
          projectId: m.projectId ?? null,
          type: m.type,
          effectiveType: eff,
          direction: m.direction,
          quantity: q,
          balanceAfter: b.onHand,
          unitCost: m.unitCost ? enc.rate(m.unitCost) : null,
          txnDate: dayOf(m.txnDate),
          reference: m.reference ?? null,
          remarks: m.remarks ?? null,
          reason: m.reason ?? null,
          idempotencyKey: m.idempotencyKey,
          sourceType: m.sourceType ?? null,
          sourceId: m.sourceId ?? null,
          reversalOfId: m.reversalOf?.id ?? null,
          createdById: this.actorId,
          createdAt: nowTs(),
        },
      });
      this.posted.push({ id, code, itemBrandId: m.itemBrandId, locationId: m.locationId, type: m.type, direction: m.direction, quantity: dec.qty(q), balanceAfter: dec.qty(b.onHand), txnDate: m.txnDate });
      if (m.type === "ADJUSTMENT" || m.type === "OPENING" || m.type === "WRITE_OFF" || m.type === "REVERSAL") {
        const verb = m.type === "OPENING" ? "Opening stock" : m.type === "ADJUSTMENT" ? `Adjustment ${m.direction === "IN" ? "+" : "−"}` : m.type === "WRITE_OFF" ? "Write-off −" : "Reversal ";
        const action = m.type === "OPENING" ? "stock.opening" : m.type === "ADJUSTMENT" ? "stock.adjusted" : m.type === "WRITE_OFF" ? "stock.written_off" : "stock.reversed";
        const entry = { organizationId: orgId, actorId: this.actorId, action, entityType: "stock" as const, entityId: id, projectId: m.projectId ?? null, summary: `${verb}${dec.qty(q)} at ${loc.name} (${code})${m.reason ? ` – ${m.reason}` : ""}` };
        this.writes.push(() => auditTx(tx, entry));
      }
    }
    for (const b of bal.values()) if (b.onHand < 0) throw new ValidationError("Stock cannot go below zero.");

    // ── Queue the writes ──
    const now = nowTs();
    keyList.forEach((k) => {
      const b = bal.get(k)!;
      if (!b.touched) return;
      const { ib, loc } = keys.get(k)!;
      const v = this.ibs.get(ib)!;
      const l = this.locs.get(loc)!;
      const reservedBy = Object.fromEntries(Object.entries(b.reservedBy).filter(([, v2]) => v2 !== 0));
      this.writes.push(() =>
        tx.set(ref(orgId, COL.stockBalances, k), {
          organizationId: orgId,
          itemBrandId: ib,
          itemId: v.itemId,
          brandId: v.brandId,
          locationId: loc,
          locationType: l.type,
          locationProjectId: l.projectId,
          onHand: b.onHand,
          reserved: b.reserved,
          reservedBy,
          lastTxnDate: b.lastTxnDate,
          updatedAt: now,
          createdAt: b.exists && b.createdAt ? b.createdAt : now,
        }),
        // Whole-document write (no merge): a merge would deep-merge `reservedBy` and keep the entry of a
        // project whose reservation was just consumed or released.
      );
    });
    for (const d of movementDocs) this.writes.push(() => tx.create(ref(orgId, COL.stockMovements, d.id), d.data));
    for (const r of res.values()) {
      if (!r.changed) continue;
      this.writes.push(() => (r.created ? tx.create(r.ref, r.data) : tx.set(r.ref, r.data)));
    }
    if (movementDocs.length) this.writes.push(() => tx.set(counterRef, { kind: "code", scope: "STOCK_TXN", value: codeNo, updatedAt: now }, { merge: true }));
    if ([...currentDelta.values()].some((v) => v !== 0)) {
      this.writes.push(() => {
        for (const [ib, delta] of currentDelta) if (delta) tx.update(ref(orgId, COL.itemBrands, ib), { currentQty: FieldValue.increment(delta), updatedAt: now });
        touch(tx, orgId, COL.itemBrands);
      });
    }
    for (const [key, d] of this.flows) {
      const [projectId, ib] = key.split("__") as [string, string];
      this.writes.push(() => writePmDelta(tx, orgId, projectId, ib, d));
    }
    return this;
  }

  /** WRITE PHASE — call after the caller's own reads; writes everything queued by `prepare`. */
  commit(): PostedMovement[] {
    if (!this.prepared) throw new Error("StockPosting.commit() before prepare()");
    if (this.committed) return this.posted;
    this.committed = true;
    for (const w of this.writes) w();
    return this.posted;
  }

  private addFlow(projectId: string, itemBrandId: string, d: PmDelta) {
    const key = `${projectId}__${itemBrandId}`;
    const cur = this.flows.get(key) ?? {};
    const site = { ...(cur.site ?? {}) };
    for (const [k, v] of Object.entries(d.site ?? {})) site[k] = (site[k] ?? 0) + v;
    this.flows.set(key, { ...cur, site, offsiteClientDelivery: (cur.offsiteClientDelivery ?? 0) + (d.offsiteClientDelivery ?? 0) });
  }

  /** Error hint: where the item actually is (non-transactional read, error path only). */
  private async whereElse(itemBrandId: string, locationId: string): Promise<string> {
    const snap = await col(this.orgId, COL.stockBalances).where("itemBrandId", "==", itemBrandId).where("onHand", ">", 0).limit(10).get();
    const rows = snap.docs
      .map((d) => d.data())
      .filter((b) => b.locationId !== locationId && this.locs.get(b.locationId) && !this.locs.get(b.locationId)!.isSystem)
      .sort((a, b) => b.onHand - a.onHand)
      .slice(0, 3);
    return rows.length ? ` It is in stock at ${rows.map((b) => `${this.locs.get(b.locationId)!.name} (${dec.qty(b.onHand)})`).join(", ")} — change the "from" location.` : " It is not in stock at any location yet.";
  }
}

/** Movement document → the PostgreSQL engine's return shape. */
export function movementView(id: string, d: DocumentData): PostedMovement {
  return { id, code: d.code, itemBrandId: d.itemBrandId, locationId: d.locationId, type: d.type, direction: d.direction, quantity: dec.qty(d.quantity), balanceAfter: dec.qty(d.balanceAfter), txnDate: new Date(`${d.txnDate}T00:00:00.000Z`) };
}

/**
 * Reversal of a posted movement: an opposite entry at the same location (never edits history).
 * The reversal's idempotency key is always `reversal:<originalId>`, so a movement can be reversed
 * once — a second attempt finds the deterministic reversal document already present.
 * READ the original yourself (`tx.get`) before calling `prepare()`.
 */
export function reversalMove(original: { id: string; data: DocumentData }, reason: string, today: Date): FsMove {
  const o = original.data;
  if (o.type === "REVERSAL") throw new ValidationError("A reversal entry cannot itself be reversed. Post a new movement instead.");
  return {
    itemBrandId: o.itemBrandId,
    locationId: o.locationId,
    projectId: o.projectId ?? null,
    type: "REVERSAL",
    direction: o.direction === "IN" ? "OUT" : "IN",
    quantity: dec.qty(o.quantity),
    txnDate: today,
    reference: o.code,
    reason,
    unitCost: o.unitCost !== null && o.unitCost !== undefined ? dec.rate(o.unitCost) : null,
    idempotencyKey: `reversal:${original.id}`,
    sourceType: o.sourceType ?? null,
    sourceId: o.sourceId ?? null,
    reversalOf: { id: original.id, type: o.type },
  };
}

/** Open (unissued) quantity of a reservation document, qty int. */
export const openOf = (r: DocumentData) => (r.quantity ?? 0) - (r.issuedQty ?? 0);

export const qtyText = (n: number) => fmtQty(BigInt(n));
