import { AsyncLocalStorage } from "node:async_hooks";
import { DocumentReference, Firestore, Query, Transaction, WriteBatch } from "firebase-admin/firestore";

/**
 * Firestore usage meter — counts what Google BILLS, so a screen's cost is measured, not guessed.
 * Used by `tests/firebase/perf.test.ts` and `scripts/firebase/perf-report.ts`; never imported by the app itself
 * (nothing in the request path pays for it).
 *
 * Billing rules mirrored:
 *   - document read ........ 1 read per document returned (a get() of a missing document is 1 read too)
 *   - query ................ 1 read per document returned, minimum 1
 *   - count() aggregation .. 1 read per 1,000 index entries matched, minimum 1
 *   - write ................ 1 per create / set / update / delete
 *   - transaction retries .. counted again (they are billed again)
 * Nested SDK calls (DocumentReference.get → getAll) are counted once, at the outermost public call.
 *
 * Measurement note: the emulator has no network latency, so milliseconds from here are only comparable between
 * runs on the same machine. Reads / writes / round trips (`calls`) are exact and carry over to production.
 */
export type Usage = { reads: number; writes: number; calls: number; ms: number };

const inner = new AsyncLocalStorage<boolean>();
let counters = { reads: 0, writes: 0, calls: 0 };
let installed = false;

const snapshotReads = (r: unknown): number => {
  if (Array.isArray(r)) return r.length; // getAll
  const o = r as { size?: number; exists?: boolean; data?: () => Record<string, unknown> } | null;
  if (o && typeof o.size === "number") return Math.max(1, o.size); // QuerySnapshot
  if (o && typeof o.exists === "boolean") return 1; // DocumentSnapshot
  const d = typeof o?.data === "function" ? o.data() : null; // AggregateQuerySnapshot
  if (d && typeof d.count === "number") return Math.max(1, Math.ceil(d.count / 1000));
  return 1;
};

function patchRead(proto: object, name: string) {
  const original = (proto as Record<string, (...a: unknown[]) => unknown>)[name]!;
  (proto as Record<string, unknown>)[name] = function (this: unknown, ...args: unknown[]) {
    if (inner.getStore()) return original.apply(this, args);
    counters.calls++;
    const result = inner.run(true, () => original.apply(this, args));
    return Promise.resolve(result).then((r) => {
      counters.reads += snapshotReads(r);
      return r;
    });
  };
}

function patchWrite(proto: object, name: string) {
  const original = (proto as Record<string, (...a: unknown[]) => unknown>)[name]!;
  (proto as Record<string, unknown>)[name] = function (this: unknown, ...args: unknown[]) {
    if (!inner.getStore()) counters.writes++;
    return inner.run(true, () => original.apply(this, args));
  };
}

/** Patches the Admin SDK once per process. */
export function installFirestoreMeter(db: Firestore): void {
  if (installed) return;
  installed = true;
  patchRead(Firestore.prototype, "getAll");
  patchRead(DocumentReference.prototype, "get");
  patchRead(Query.prototype, "get");
  patchRead(Transaction.prototype, "get");
  patchRead(Object.getPrototypeOf(db.collection("_meter").count()), "get");
  for (const w of ["create", "set", "update", "delete"]) {
    patchWrite(DocumentReference.prototype, w);
    patchWrite(WriteBatch.prototype, w);
    patchWrite(Transaction.prototype, w);
  }
}

/** Runs `fn` and returns what it cost. Not re-entrant: measure one thing at a time. */
export async function measure<T>(fn: () => Promise<T>): Promise<{ result: T } & Usage> {
  counters = { reads: 0, writes: 0, calls: 0 };
  const t0 = performance.now();
  const result = await fn();
  const ms = Math.round((performance.now() - t0) * 10) / 10;
  return { result, ...counters, ms };
}

/** Billing estimate in USD for asia-south1 (Mumbai) Standard edition: 0.03 / 100k reads, 0.09 / 100k writes. Check current pricing. */
export const estimateUsd = (u: Pick<Usage, "reads" | "writes">) => (u.reads * 0.03 + u.writes * 0.09) / 100_000;
