import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { cache } from "react";
import { FieldValue, Timestamp, type CollectionReference, type DocumentData, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { formatCode, type CodeScopeKey } from "@/lib/codes";
import { DOC_TYPES, fiscalYearOf, formatDocNumber, type DocType } from "@/lib/doc-numbering";
import { ConflictError } from "@/lib/errors";
import type { AuditEntityType } from "@/lib/audit";
import { adminDb } from "./admin";
import { COL, colPath, docPath, ids, orgPath, uniqueKey, type CollectionName } from "./paths";

/**
 * Shared Firestore building blocks for the server-side services (Batch 2+).
 *
 * Rules every service follows (see docs/firebase-migration/DATA-MAPPING.md):
 *  - Ids are `randomUUID()` — the existing zod schemas validate ids as UUIDs, so forms,
 *    URLs and server actions stay unchanged.
 *  - Business dates ("YYYY-MM-DD") are stored as strings; instants as Timestamps. Services
 *    convert back to `Date` so pages receive the same shapes as from Prisma.
 *  - Optional fields are written as `null`, never `undefined`.
 *  - A transaction reads everything first, then writes (Firestore requirement). Helpers that
 *    read AND write (`allocateCode`, `claimUnique`) must be the LAST reads of a transaction.
 */

export const fdb = () => adminDb();
export const newId = (): string => randomUUID();
export const nowTs = (): Timestamp => Timestamp.now();

/**
 * Deterministic UUID (RFC 4122 layout, SHA-256 based) from a namespace + business-key parts.
 * Used where an id must be BOTH a valid UUID (zod schemas, URLs, attachment entity ids) AND
 * derived from a key, so that `tx.create()` makes a duplicate impossible: one stock movement per
 * idempotency key, one project requirement per project × item–brand.
 */
export function deterministicUuid(namespace: string, ...parts: string[]): string {
  const h = createHash("sha256").update([namespace, ...parts].join("\u0000")).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export const orgRef = (orgId: string) => fdb().doc(orgPath(orgId));
export const col = (orgId: string, name: CollectionName): CollectionReference<DocumentData> => fdb().collection(colPath(orgId, name));
export const ref = (orgId: string, name: CollectionName, id: string): DocumentReference<DocumentData> => fdb().doc(docPath(orgId, name, id));

/** Timestamp | Date | "YYYY-MM-DD" | null → Date | null (UTC midnight for business dates, as Prisma DATE). */
export function toDate(v: unknown): Date | null {
  if (v === null || v === undefined || v === "") return null;
  if (v instanceof Timestamp) return v.toDate();
  if (v instanceof Date) return v;
  if (typeof v === "string") return /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00.000Z`) : new Date(v);
  if (typeof v === "object" && v && "toDate" in v && typeof (v as { toDate: unknown }).toDate === "function") return (v as { toDate: () => Date }).toDate();
  return null;
}
/** Non-null variant for required timestamps (createdAt / updatedAt). */
export const toDateReq = (v: unknown): Date => toDate(v) ?? new Date(0);
/** Date → business date string (or null). */
export const dayStr = (d: Date | null | undefined): string | null => (d ? d.toISOString().slice(0, 10) : null);

export const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
export const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
export const lower = (s: string | null | undefined) => (s ?? "").toLocaleLowerCase("en-IN");
/** Case-insensitive "contains" used by list searches (same semantics as Prisma `mode: insensitive`). */
export const has = (hay: string | null | undefined, needle: string) => lower(hay).includes(lower(needle));

/** Removes `undefined` values (Firestore rejects them) — callers should already pass `null`. */
export function clean<T extends Record<string, unknown>>(data: T): T {
  return Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) as T;
}

// ─────────────────────────────── Audit ───────────────────────────────

export type FsAuditEntry = {
  organizationId: string;
  actorId: string | null;
  action: string;
  entityType: AuditEntityType;
  entityId?: string | null;
  projectId?: string | null;
  summary?: string | null;
  metadata?: unknown;
  ipAddress?: string | null;
};

function auditDoc(e: FsAuditEntry) {
  return {
    organizationId: e.organizationId,
    actorId: e.actorId,
    action: e.action,
    entityType: e.entityType,
    entityId: e.entityId ?? null,
    projectId: e.projectId ?? null,
    summary: e.summary ?? null,
    // JSON round-trip drops undefined and class instances (Decimal → string).
    metadata: e.metadata === undefined ? null : JSON.parse(JSON.stringify(e.metadata)),
    ipAddress: e.ipAddress ?? null,
    createdAt: nowTs(),
  };
}

/** Append-only audit entry written in the caller's transaction (write-only, no read). */
export function auditTx(tx: Transaction, e: FsAuditEntry): void {
  tx.create(col(e.organizationId, COL.auditLog).doc(newId()), auditDoc(e));
}
/** Audit entry outside a transaction. */
export async function audit(e: FsAuditEntry): Promise<void> {
  await col(e.organizationId, COL.auditLog).doc(newId()).create(auditDoc(e));
}

// ─────────────────────────── Codes & numbering ───────────────────────────

const codeCounterRef = (orgId: string, scope: CodeScopeKey) => ref(orgId, COL.counters, ids.counter(`CODE_${scope}`, "ALL"));

/**
 * Next business code (PRJ-0001, TSK-00001 …). Reads the counter (locking it for the
 * transaction) and writes the increment — it must be the LAST read of the transaction.
 * Two concurrent creators cannot get the same number: the losing transaction is retried.
 */
export async function allocateCode(tx: Transaction, orgId: string, scope: CodeScopeKey): Promise<string> {
  const r = codeCounterRef(orgId, scope);
  const snap = await tx.get(r);
  const value = ((snap.get("value") as number | undefined) ?? 0) + 1;
  tx.set(r, { kind: "code", scope, value, updatedAt: nowTs() }, { merge: true });
  return formatCode(scope, value);
}

/** Next commercial document number (PO/2026-27/0001) — same rules as `lib/doc-numbering`. Last read of the transaction. */
export async function allocateDocNumber(tx: Transaction, orgId: string, docType: DocType, docDate: Date): Promise<string> {
  const settings = await tx.get(ref(orgId, COL.settings, "org"));
  const series = (settings.get(`series.${docType}`) ?? null) as { prefix?: string; width?: number; includeFiscalYear?: boolean } | null;
  const prefix = series?.prefix ?? DOC_TYPES[docType].prefix;
  const width = series?.width ?? 4;
  const yearly = series?.includeFiscalYear ?? true;
  const fy = yearly ? fiscalYearOf(docDate) : "ALL";
  const r = ref(orgId, COL.counters, ids.counter(docType, fy));
  const snap = await tx.get(r);
  const value = ((snap.get("value") as number | undefined) ?? 0) + 1;
  tx.set(r, { kind: "document", docType, fiscalYear: fy, value, updatedAt: nowTs() }, { merge: true });
  return formatDocNumber(prefix, yearly ? fy : null, value, width);
}

// ─────────────────────────── Unique guards ───────────────────────────

export const uniqueRef = (orgId: string, kind: string, ...parts: string[]) => ref(orgId, COL.uniques, uniqueKey(kind, ...parts));

/**
 * Case-insensitive uniqueness (replaces a UNIQUE index): `uniques/{key}` is owned by one
 * record. READ phase: reads (and locks) the guard and throws ConflictError when another record
 * owns the value. Returns the WRITE-phase function — call it after all reads of the
 * transaction (Firestore requires every read before the first write).
 */
export async function claimUnique(tx: Transaction, orgId: string, kind: string, value: string, ownerId: string, conflict: () => ConflictError): Promise<() => void> {
  const r = uniqueRef(orgId, kind, value);
  const snap = await tx.get(r);
  if (snap.exists && snap.get("ownerId") !== ownerId) throw conflict();
  return () => {
    if (!snap.exists) tx.set(r, { kind, ownerId, createdAt: nowTs() });
  };
}
/** Releases a guard the record no longer uses (e.g. after a rename). Write-only. */
export function releaseUnique(tx: Transaction, orgId: string, kind: string, value: string): void {
  tx.delete(uniqueRef(orgId, kind, value));
}

// ─────────────── Cached org master data (exact cross-instance invalidation) ───────────────

/**
 * Reference collections (users, departments, projects, parties, items, brands, item-brands,
 * locations) are small per organisation and are read in full for search / sort / counts.
 * They are cached in memory per server instance and invalidated EXACTLY: every write to a
 * cached collection bumps `orgs/{org}/meta/versions.{collection}` in the same transaction,
 * and every read first fetches that one document (1 read) — a stale copy is never served.
 * Data is org-wide (not permission-scoped); services apply the actor's access rules after.
 */
export const CACHED = [COL.users, COL.departments, COL.projects, COL.parties, COL.items, COL.brands, COL.itemBrands, COL.locations, COL.tasks] as const;
export type CachedCollection = (typeof CACHED)[number];

const versionsRef = (orgId: string) => fdb().doc(`${orgPath(orgId)}/meta/versions`);

/** Marks a cached collection changed (write-only; inside the same transaction / batch as the change). */
export function touch(tx: Transaction | FirebaseFirestore.WriteBatch, orgId: string, ...cols: CachedCollection[]): void {
  const data: Record<string, FieldValue> = {};
  for (const c of cols) data[c] = FieldValue.increment(1);
  (tx as Transaction).set(versionsRef(orgId), data, { merge: true });
}

type Entry = { version: number; at: number; docs: Map<string, DocumentData & { id: string }> };
const g = globalThis as unknown as { __watconFsCache?: Map<string, Entry> };
const memo: Map<string, Entry> = (g.__watconFsCache ??= new Map());
/** Safety net: even unchanged data is re-read at least this often. */
const MAX_AGE_MS = 10 * 60_000;

/**
 * The versions document, deduplicated per React server request (`cache`), so several loaders
 * in one page render share one read. Outside a render (server actions, scripts, tests) React's
 * `cache` does not memoise, so a read after a write always sees the new version.
 */
const versions = cache(async (orgId: string): Promise<Record<string, number>> => {
  const s = await versionsRef(orgId).get();
  return (s.data() ?? {}) as Record<string, number>;
});

/**
 * `fields` (optional) is a field mask: only those fields are read AND cached (tasks: the long description stays on the
 * server). A collection must always be loaded with the same mask — the cache is keyed by collection.
 */
export async function loadAll(orgId: string, name: CachedCollection, fields?: readonly string[]): Promise<Map<string, DocumentData & { id: string }>> {
  const key = `${orgId}/${name}`;
  const version = (await versions(orgId))[name] ?? 0;
  const hit = memo.get(key);
  if (hit && hit.version === version && Date.now() - hit.at < MAX_AGE_MS) return hit.docs;
  const q = col(orgId, name);
  const snap = await (fields ? q.select(...fields) : q).get();
  const docs = new Map(snap.docs.map((d) => [d.id, { ...d.data(), id: d.id }]));
  memo.set(key, { version, at: Date.now(), docs });
  return docs;
}
export async function listAll(orgId: string, name: CachedCollection, fields?: readonly string[]) {
  return [...(await loadAll(orgId, name, fields)).values()];
}
/** Test helper: forget cached data (emulator data is wiped between tests). */
export function resetFsCache(): void {
  memo.clear();
}

// ─────────────────────────── List helpers ───────────────────────────

export type SortDir = "asc" | "desc";
const collator = new Intl.Collator("en-IN", { sensitivity: "base", numeric: true });

/** Stable comparator: nulls always last (Prisma `nulls: "last"`), ties by `tie` key. */
export function by<T>(key: (r: T) => string | number | Date | null | undefined, dir: SortDir, tie?: (r: T) => string): (a: T, b: T) => number {
  const sign = dir === "asc" ? 1 : -1;
  return (a, b) => {
    const x = key(a);
    const y = key(b);
    const xn = x === null || x === undefined;
    const yn = y === null || y === undefined;
    let c = 0;
    if (xn && yn) c = 0;
    else if (xn) return 1;
    else if (yn) return -1;
    else if (x instanceof Date && y instanceof Date) c = sign * (x.getTime() - y.getTime());
    else if (typeof x === "number" && typeof y === "number") c = sign * (x - y);
    else c = sign * collator.compare(String(x), String(y));
    if (c === 0 && tie) c = collator.compare(tie(a), tie(b));
    return c;
  };
}

export function paginate<T>(rows: T[], page: number, pageSize: number): T[] {
  return rows.slice((page - 1) * pageSize, page * pageSize);
}
