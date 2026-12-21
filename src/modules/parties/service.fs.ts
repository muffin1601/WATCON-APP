import "server-only";
import type { DocumentData } from "firebase-admin/firestore";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { usersById } from "@/lib/firebase/masters";
import { dec, enc } from "@/lib/firebase/numbers";
import { COL } from "@/lib/firebase/paths";
import { allocateCode, auditTx, by, claimUnique, has, listAll, lower, newId, nowTs, paginate, ref, releaseUnique, str, toDateReq, touch, type SortDir } from "@/lib/firebase/store";
import { can } from "@/lib/permissions/definitions";
import { parseInput, requirePermission } from "@/modules/commercial/core";
import type { Api } from "./service.types";
import { partyCapabilities } from "./service.shared";
import { z } from "zod";
import { MAX_ADDRESSES, addressesOf, partyAddressSchema, type PartyAddress } from "./addresses";
import { partyInputSchema, partyListQuerySchema } from "./validation";

/**
 * Clients & suppliers on Firestore (`orgs/{org}/parties`). Duplicate names (case-insensitive)
 * and GSTINs are blocked by `uniques` guards claimed in the same transaction as the write.
 * Credit limit: money ×100; TDS rate: pct ×100 (scaled integers).
 */

type PartyDoc = DocumentData & { id: string };
const NAME = "party_name";
const GSTIN = "party_gstin";
const money2 = (v: unknown) => (v === null || v === undefined ? null : dec.money(v));
const pct2 = (v: unknown) => (v === null || v === undefined ? null : Number(dec.pct(v)).toFixed(2));

export const listParties: Api["listParties"] = async (actor, raw) => {
  requirePermission(actor, "parties.view");
  const q = partyListQuerySchema.parse(raw ?? {});
  let rows = await listAll(actor.organizationId, COL.parties);
  if (q.type === "client") rows = rows.filter((p) => p.isClient);
  if (q.type === "supplier") rows = rows.filter((p) => p.isSupplier);
  if (q.status) rows = rows.filter((p) => p.status === q.status);
  if (q.q) rows = rows.filter((p) => has(p.name, q.q!) || has(p.code, q.q!) || has(p.gstin, q.q!) || has(p.city, q.q!) || has(p.contactPerson, q.q!));
  rows.sort(by<PartyDoc>((p) => (q.sort === "createdAt" ? toDateReq(p.createdAt) : q.sort === "name" ? lower(p.name) : p.code), q.dir as SortDir, (p) => p.id));
  return {
    rows: paginate(rows, q.page, q.pageSize).map((p) => ({ id: p.id, code: p.code, name: p.name, isClient: !!p.isClient, isSupplier: !!p.isSupplier, gstin: str(p.gstin), stateCode: str(p.stateCode), city: str(p.city), phone: str(p.phone), contactPerson: str(p.contactPerson), paymentTermsDays: p.paymentTermsDays ?? null, status: p.status })),
    total: rows.length,
    page: q.page,
    pageSize: q.pageSize,
    query: q,
  } as Awaited<ReturnType<Api["listParties"]>>;
};

export const partyOptions: Api["partyOptions"] = async (actor, kind) => {
  if (!can(actor, "parties.view") && !can(actor, "po.view") && !can(actor, "cpo.view") && !can(actor, "bills.view") && !can(actor, "payments.view") && !can(actor, "rfq.view") && !can(actor, "grn.view")) return [];
  const rows = (await listAll(actor.organizationId, COL.parties)).filter((p) => (kind === "client" ? p.isClient : kind === "supplier" ? p.isSupplier : true));
  return rows
    .sort(by((p) => p.name as string, "asc"))
    .slice(0, 3000)
    .map((p) => ({ id: p.id, code: p.code, name: p.name, gstin: str(p.gstin), stateCode: str(p.stateCode), paymentTermsDays: p.paymentTermsDays ?? null, tdsSection: str(p.tdsSection), tdsRate: pct2(p.tdsRate), status: p.status, addresses: kind === "supplier" ? [] : addressesOf(p.addresses).filter((a) => a.status === "ACTIVE") }));
};

const FIELDS = ["name", "legalName", "isClient", "isSupplier", "gstin", "pan", "stateCode", "address", "city", "pincode", "contactPerson", "phone", "email", "whatsappNumber", "paymentTermsDays", "tdsSection", "bankName", "bankAccount", "ifsc", "notes", "status"] as const;

export const getParty: Api["getParty"] = async (actor, id) => {
  requirePermission(actor, "parties.view");
  const snap = await ref(actor.organizationId, COL.parties, id).get();
  if (!snap.exists) throw new NotFoundError("Party");
  const p = snap.data()!;
  const creator = p.createdById ? (await usersById(actor.organizationId)).get(p.createdById) : undefined;
  return {
    id,
    organizationId: actor.organizationId,
    code: p.code,
    ...Object.fromEntries(FIELDS.map((k) => [k, p[k] ?? null])),
    isClient: !!p.isClient,
    isSupplier: !!p.isSupplier,
    createdById: str(p.createdById),
    createdAt: toDateReq(p.createdAt),
    updatedAt: toDateReq(p.updatedAt),
    createdBy: creator ? { fullName: creator.fullName } : null,
    creditLimit: money2(p.creditLimit),
    tdsRate: pct2(p.tdsRate),
    addresses: addressesOf(p.addresses),
    capabilities: partyCapabilities(actor),
  } as Awaited<ReturnType<Api["getParty"]>>;
};

const nameClash = (name: string) => () => new ConflictError(`A party named "${name}" already exists.`, { name: "A party with this name already exists." });
const gstinClash = () => new ConflictError("GSTIN already registered for another party.", { gstin: "Already used by another party." });

type PartyData = ReturnType<typeof partyInputSchema.parse>;
const toDoc = (data: PartyData) => ({ ...data, nameLower: lower(data.name), creditLimit: data.creditLimit === null ? null : enc.money(data.creditLimit), tdsRate: data.tdsRate === null ? null : enc.pct(data.tdsRate) });

export const createParty: Api["createParty"] = async (actor, input) => {
  requirePermission(actor, "parties.manage");
  const data = parseInput(partyInputSchema, input);
  // Billing / delivery addresses entered on the Add form become the first entries of the client's address book.
  const extra = parseInput(z.array(partyAddressSchema).max(MAX_ADDRESSES), (input as { addresses?: unknown } | null)?.addresses ?? []);
  if (extra.length && !data.isClient) throw new ValidationError("Billing and delivery addresses are kept for clients. Mark this party as a client first.");
  const labels = extra.map((a) => a.label.toLowerCase());
  if (new Set(labels).size !== labels.length) throw new ValidationError("Each address needs its own label.");
  const book: PartyAddress[] = extra.map((a) => ({ ...a, id: newId(), status: "ACTIVE" as const }));
  for (const role of ["isDefaultBilling", "isDefaultDelivery"] as const) {
    let seen = false;
    for (const a of book) {
      if (a[role] && seen) a[role] = false;
      seen ||= a[role];
    }
  }
  const id = newId();
  const now = nowTs();
  const code = await adminDb().runTransaction(async (tx) => {
    const claims = [await claimUnique(tx, actor.organizationId, NAME, data.name, id, nameClash(data.name))];
    if (data.gstin) claims.push(await claimUnique(tx, actor.organizationId, GSTIN, data.gstin, id, gstinClash));
    const code = await allocateCode(tx, actor.organizationId, "PARTY");
    claims.forEach((commit) => commit());
    tx.create(ref(actor.organizationId, COL.parties, id), { ...toDoc(data), addresses: book, organizationId: actor.organizationId, code, createdById: actor.id, createdAt: now, updatedAt: now });
    touch(tx, actor.organizationId, COL.parties);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "party.created", entityType: "party", entityId: id, summary: `Created ${[data.isClient && "client", data.isSupplier && "supplier"].filter(Boolean).join(" & ")} ${code} – ${data.name}` });
    return code;
  });
  return { id, code, name: data.name } as Awaited<ReturnType<Api["createParty"]>>;
};

export const updateParty: Api["updateParty"] = async (actor, id, input) => {
  requirePermission(actor, "parties.manage");
  const data = parseInput(partyInputSchema, input);
  const r = ref(actor.organizationId, COL.parties, id);
  const result = await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(r);
    if (!snap.exists) throw new NotFoundError("Party");
    const before = snap.data()!;
    const claims: (() => void)[] = [];
    if (lower(before.name) !== lower(data.name)) claims.push(await claimUnique(tx, actor.organizationId, NAME, data.name, id, nameClash(data.name)));
    if (data.gstin && data.gstin !== before.gstin) claims.push(await claimUnique(tx, actor.organizationId, GSTIN, data.gstin, id, gstinClash));
    claims.forEach((commit) => commit());
    if (lower(before.name) !== lower(data.name)) releaseUnique(tx, actor.organizationId, NAME, before.name);
    if (before.gstin && before.gstin !== data.gstin) releaseUnique(tx, actor.organizationId, GSTIN, before.gstin);
    const prev: Record<string, unknown> = { ...before, creditLimit: money2(before.creditLimit), tdsRate: pct2(before.tdsRate) };
    const changed = (Object.keys(data) as (keyof PartyData)[]).filter((k) => String(prev[k] ?? "") !== String(data[k] ?? ""));
    tx.update(r, { ...toDoc(data), updatedAt: nowTs() });
    touch(tx, actor.organizationId, COL.parties);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: before.status !== data.status ? (data.status === "ACTIVE" ? "party.activated" : "party.deactivated") : "party.updated", entityType: "party", entityId: id, summary: `Updated ${before.code} – ${data.name}${changed.length ? ` (${changed.join(", ")})` : ""}`, metadata: { changed } });
    return { id, code: before.code as string, name: data.name };
  });
  return result as Awaited<ReturnType<Api["updateParty"]>>;
};

export const partyAccess: Api["partyAccess"] = async (actor, id) => {
  if (!can(actor, "parties.view")) return null;
  const snap = await ref(actor.organizationId, COL.parties, id).get();
  if (!snap.exists) return null;
  return { projectId: null, label: `${snap.get("code")} – ${snap.get("name")}`, canView: true, canUpload: can(actor, "parties.manage"), locked: false };
};
