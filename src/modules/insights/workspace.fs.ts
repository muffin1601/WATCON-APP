import "server-only";
import type { DocumentData } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase/admin";
import { dec } from "@/lib/firebase/numbers";
import { projectsById, usersById } from "@/lib/firebase/masters";
import { COL, type CollectionName } from "@/lib/firebase/paths";
import { col, has, ref, toDate, toDateReq } from "@/lib/firebase/store";
import { can, type Actor } from "@/lib/permissions/definitions";
import { assertProjectVisibleFs, locationsById, partiesById, scopeFilter } from "@/modules/commercial/core.fs";
import { visibleAttachmentTypes } from "@/modules/documents/visibility";
import { startOfToday } from "@/modules/tasks/rules";
import type * as approvals from "./approvals";
import type * as ws from "./workspace";

/**
 * Firestore views behind the project workspace document tabs, the Inbox and the document browser
 * (Batch 3). Covers the kinds whose modules run on Firestore — sales orders, client POs, rate
 * enquiries, purchase orders, site receipts, challans. Billing / payables kinds (running bills,
 * supplier bills, payments, notes, receipts) and the retired requisitions return nothing here:
 * their modules are still PostgreSQL-only and the pages hide those tabs.
 */

type Row = DocumentData & { id: string };
const FS_KINDS: Partial<Record<ws.DocKind, CollectionName>> = { so: COL.salesOrders, cpo: COL.clientPos, rfq: COL.rfqs, po: COL.purchaseOrders, grn: COL.grns, challan: COL.challans, rabill: COL.raBills, bill: COL.supplierBills, payment: COL.payments, receipt: COL.payments, note: COL.adjustmentNotes };
const OPEN_PO = ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"];
const CHALLAN_LABEL: Record<string, string> = { ISSUE_TO_SITE: "Issue to site", SITE_TO_SITE: "Site to site", RETURN_TO_STORE: "Return to store", RETURN_TO_SUPPLIER: "Return to supplier", CLIENT_DELIVERY: "Client delivery" };
const iso = (v: unknown) => toDate(v)?.toISOString() ?? null;
const ms = (v: unknown) => toDate(v)?.getTime() ?? 0;

async function projectRows(orgId: string, kind: ws.DocKind, projectId: string): Promise<Row[]> {
  const c = FS_KINDS[kind];
  if (!c) return [];
  const snap = await col(orgId, c).where("projectId", "==", projectId).get();
  const rows: Row[] = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
  // Payments and receipts share one collection: supplier payments are OUT, client receipts IN.
  return kind === "payment" ? rows.filter((r) => r.direction === "OUT") : kind === "receipt" ? rows.filter((r) => r.direction === "IN") : rows;
}

export async function listProjectDocs(actor: Actor, projectId: string, kind: ws.DocKind, query: ws.DocListQuery, consts: { DOC_KINDS: typeof ws.DOC_KINDS; DOC_STATUSES: typeof ws.DOC_STATUSES; DOC_PAGE_SIZE: number }): Promise<ws.DocPage> {
  const pageSize = Math.min(100, Math.max(5, Math.floor(query.pageSize ?? consts.DOC_PAGE_SIZE) || consts.DOC_PAGE_SIZE));
  const page = Math.max(1, Math.floor(query.page ?? 1) || 1);
  if (!can(actor, consts.DOC_KINDS[kind].view)) return { rows: [], total: 0, page, pageSize };
  await assertProjectVisibleFs(actor, projectId);
  const q = query.q?.trim().slice(0, 100) || undefined;
  const status = query.status && consts.DOC_STATUSES[kind].includes(query.status) ? query.status : undefined;
  const orgId = actor.organizationId;
  const [all, parties] = await Promise.all([projectRows(orgId, kind, projectId), partiesById(orgId)]);
  const path = consts.DOC_KINDS[kind].path;
  const today = startOfToday().getTime();
  const partyName = (r: Row) => (r.partyId ? (parties.get(r.partyId)?.name ?? null) : null);
  let rows = all.filter((r) => !status || r.status === status);
  if (q) {
    const extra = (r: Row) => [r.title, r.supplierChallanNo, r.vehicleNo, r.clientPoNumber, r.supplierInvoiceNo, r.reference, r.reason].filter(Boolean) as string[];
    rows = rows.filter((r) => has(r.number, q) || has(partyName(r), q) || extra(r).some((x) => has(x, q)));
  }
  const dateOf = (r: Row) => (kind === "so" ? r.orderDate : kind === "cpo" ? r.poDate : kind === "po" ? r.orderDate : kind === "rabill" ? r.billDate : kind === "bill" ? r.invoiceDate : kind === "payment" || kind === "receipt" ? r.paymentDate : kind === "note" ? r.noteDate : kind === "grn" ? r.receiptDate : kind === "challan" ? (r.dispatchDate ?? r.createdAt) : r.createdAt);
  rows.sort((a, b) => ms(dateOf(b)) - ms(dateOf(a)) || ms(b.createdAt) - ms(a.createdAt));
  const pageRows = rows.slice((page - 1) * pageSize, page * pageSize);
  // Referenced numbers / names for this page only.
  const refNumbers = new Map<string, string>();
  if (kind === "grn" || kind === "so") {
    const refs = pageRows.flatMap((r) => [r.poId ? ref(orgId, COL.purchaseOrders, r.poId) : null, r.challanId ? ref(orgId, COL.challans, r.challanId) : null, r.clientPoId ? ref(orgId, COL.clientPos, r.clientPoId) : null].filter((x): x is NonNullable<typeof x> => !!x));
    if (refs.length) for (const s of await adminDb().getAll(...refs)) if (s.exists) refNumbers.set(s.id, s.get("number"));
  }
  const quoteCounts = new Map<string, number>();
  if (kind === "rfq") await Promise.all(pageRows.map(async (r) => quoteCounts.set(r.id, (await col(orgId, COL.supplierQuotations).where("rfqId", "==", r.id).count().get()).data().count)));
  const locs = kind === "challan" ? await locationsById(orgId) : null;
  const money = (v: unknown) => dec.money(v ?? 0);
  const day = (v: unknown) => toDate(v)?.toISOString().slice(0, 10) ?? null;
  const map = (r: Row): ws.DocRow => {
    const base = { id: r.id, href: `${path}/${r.id}`, party: partyName(r), status: r.status as string, overdue: false };
    switch (kind) {
      case "so":
        return { ...base, number: r.revision ? `${r.number} rev ${r.revision}` : r.number, date: iso(r.orderDate), title: r.clientPoId && refNumbers.get(r.clientPoId) ? `Under ${refNumbers.get(r.clientPoId)}` : null, amount: money(r.total), secondary: r.deliveryDate ? `Deliver by ${day(r.deliveryDate)}` : null, overdue: !!r.deliveryDate && ms(r.deliveryDate) < today && ["APPROVED", "PARTIALLY_FULFILLED"].includes(r.status) };
      case "cpo":
        return { ...base, number: r.number, date: iso(r.poDate), title: `Client ref ${r.clientPoNumber ?? ""}${r.revision ? ` · rev ${r.revision}` : ""}`, amount: money(r.total), secondary: r.endDate ? `Ends ${day(r.endDate)}` : null };
      case "rfq":
        return { ...base, party: null, number: r.number, date: iso(r.createdAt), title: r.title ?? null, amount: null, secondary: `${quoteCounts.get(r.id) ?? 0} of ${(r.suppliers ?? []).length} suppliers quoted` };
      case "po":
        return { ...base, number: r.revision ? `${r.number} rev ${r.revision}` : r.number, date: iso(r.orderDate), title: null, amount: money(r.total), secondary: r.expectedDate ? `Expected ${day(r.expectedDate)}` : null, overdue: !!r.expectedDate && ms(r.expectedDate) < today && OPEN_PO.includes(r.status) };
      case "rabill":
        return { ...base, number: `${r.number} (RA-${r.raNumber})`, date: iso(r.billDate), title: `${r.clientPoId ? "Client PO" : "Sales order"} · ${day(r.periodFrom)} to ${day(r.periodTo)}`, amount: (r.certifiedAmount ?? 0) > 0 ? money(r.certifiedAmount) : money(r.claimedAmount), secondary: (r.certifiedAmount ?? 0) > 0 ? `Claimed ${money(r.claimedAmount)}` : "Claimed (not yet certified)" };
      case "bill":
        return { ...base, number: r.number, date: iso(r.invoiceDate), title: `Supplier invoice ${r.supplierInvoiceNo}`, amount: money(r.total), secondary: r.matchStatus === "EXCEPTION" ? "Match exceptions" : r.dueDate ? `Due ${day(r.dueDate)}` : null, overdue: !!r.dueDate && ms(r.dueDate) < today && ["APPROVED", "PARTIALLY_PAID"].includes(r.status) };
      case "payment":
      case "receipt": {
        const unallocated = (r.amount ?? 0) + (r.tdsAmount ?? 0) - (r.allocatedAmount ?? 0);
        return { ...base, number: r.number, date: iso(r.paymentDate), title: `${String(r.mode).replace(/_/g, " ").toLowerCase()}${r.reference ? ` · ${r.reference}` : ""}`, amount: money(r.amount), secondary: r.status === "POSTED" && unallocated > 0 ? `Unallocated ${money(unallocated)}` : null };
      }
      case "note":
        return { ...base, number: r.number, date: iso(r.noteDate), title: `${r.noteType === "CREDIT" ? "Credit" : "Debit"} note · ${r.partyRole === "SUPPLIER" ? "supplier" : "client"}`, amount: money(r.total), secondary: r.reason ?? null };
      case "grn":
        return { ...base, number: r.number, date: iso(r.receiptDate), title: r.poId && refNumbers.get(r.poId) ? `Against ${refNumbers.get(r.poId)}` : r.challanId && refNumbers.get(r.challanId) ? `Against ${refNumbers.get(r.challanId)}` : null, amount: null, secondary: r.supplierChallanNo ? `Supplier challan ${r.supplierChallanNo}` : null };
      default:
        return { ...base, number: r.number, date: iso(r.dispatchDate ?? r.createdAt), title: CHALLAN_LABEL[r.type] ?? r.type, amount: null, secondary: [locs?.get(r.fromLocationId)?.name, locs?.get(r.toLocationId)?.name].filter(Boolean).join(" → ") || null, overdue: r.status === "DISPATCHED" && !!r.expectedDate && ms(r.expectedDate) < today };
    }
  };
  return { rows: pageRows.map(map), total: rows.length, page, pageSize };
}

export async function projectDocCounts(actor: Actor, projectId: string, consts: { DOC_KINDS: typeof ws.DOC_KINDS; DOC_PENDING: typeof ws.DOC_PENDING }): Promise<Partial<Record<ws.DocKind, ws.DocCount>>> {
  const kinds = (Object.keys(FS_KINDS) as ws.DocKind[]).filter((k) => can(actor, consts.DOC_KINDS[k].view));
  const res = await Promise.all(kinds.map(async (k) => [k, await projectRows(actor.organizationId, k, projectId)] as const));
  return Object.fromEntries(
    res.map(([k, rows]) => {
      const p = consts.DOC_PENDING[k];
      return [k, { total: rows.length, pending: p ? rows.filter((r) => p.statuses.includes(r.status)).length : 0, pendingLabel: p?.label ?? null }];
    }),
  );
}

// ─────────────────────────── Inbox ───────────────────────────

type Src = { kind: approvals.ApprovalKind; label: string; action: string; permission: Parameters<typeof can>[1]; alt: Parameters<typeof can>[1]; path: string; collection: CollectionName; status: string; at: string; by: string; amount?: string };
const SOURCES: Src[] = [
  { kind: "po", label: "Purchase order", action: "Finalize purchase order", permission: "po.approve", alt: "po.create", path: "/purchase-orders", collection: COL.purchaseOrders, status: "PENDING_APPROVAL", at: "submittedAt", by: "submittedById", amount: "total" },
  { kind: "rfq", label: "Rate enquiry award", action: "Confirm supplier award", permission: "rfq.approve", alt: "rfq.manage", path: "/rate-enquiries", collection: COL.rfqs, status: "AWARD_PENDING", at: "awardProposedAt", by: "awardProposedById" },
  { kind: "grn", label: "Site receipt", action: "Confirm receipt", permission: "grn.post", alt: "grn.create", path: "/site-receipts", collection: COL.grns, status: "SUBMITTED", at: "submittedAt", by: "submittedById" },
  { kind: "cpo", label: "Client PO", action: "Finalize client PO", permission: "cpo.approve", alt: "cpo.manage", path: "/client-pos", collection: COL.clientPos, status: "PENDING_APPROVAL", at: "submittedAt", by: "submittedById", amount: "total" },
  { kind: "so", label: "Sales order", action: "Confirm sales order", permission: "so.approve", alt: "so.manage", path: "/sales-orders", collection: COL.salesOrders, status: "PENDING_APPROVAL", at: "submittedAt", by: "submittedById", amount: "total" },
];

export const listApprovals = async (actor: Actor, opts: { projectId?: string } = {}): Promise<approvals.ApprovalItem[]> => {
  const sources = SOURCES.filter((s) => can(actor, s.permission) || can(actor, s.alt));
  if (!sources.length) return [];
  const orgId = actor.organizationId;
  const [visible, projects, parties, users] = await Promise.all([scopeFilter(actor), projectsById(orgId), partiesById(orgId), usersById(orgId)]);
  const items: approvals.ApprovalItem[] = [];
  for (const s of sources) {
    const snap = await col(orgId, s.collection).where("status", "==", s.status).limit(100).get();
    for (const d of snap.docs) {
      const r = d.data();
      if (opts.projectId && r.projectId !== opts.projectId) continue;
      if (!visible(r.projectId ?? null)) continue;
      const p = r.projectId ? projects.get(r.projectId) : undefined;
      items.push({
        kind: s.kind,
        kindLabel: s.label,
        action: s.action,
        id: d.id,
        number: r.number,
        href: `${s.path}/${d.id}`,
        project: p ? { id: p.id, code: p.code, name: p.name } : null,
        party: r.partyId ? (parties.get(r.partyId)?.name ?? null) : null,
        amount: s.amount ? dec.money(r[s.amount] ?? 0) : null,
        waitingSince: toDateReq(r[s.at] ?? r.createdAt).toISOString(),
        requestedBy: r[s.by] ? (users.get(r[s.by])?.fullName ?? null) : null,
        mine: true,
        blockedReason: null,
      } as approvals.ApprovalItem);
    }
  }
  return items.sort((a, b) => a.waitingSince.localeCompare(b.waitingSince));
};

/** Pending SO amendment requests (`soAmendments`): Super Admin decides; others see their own as waiting. */
export const listSoAmendmentRequests = async (actor: Actor, opts: { projectId?: string } = {}): Promise<approvals.AmendmentRequestItem[]> => {
  const isSuper = actor.role === "SUPER_ADMIN";
  if (!isSuper && !can(actor, "so.view")) return [];
  const orgId = actor.organizationId;
  let q = col(orgId, COL.soAmendments).where("status", "==", "PENDING");
  if (opts.projectId) q = q.where("projectId", "==", opts.projectId);
  const [snap, visible, projects, users] = await Promise.all([q.limit(200).get(), scopeFilter(actor), projectsById(orgId), usersById(orgId)]);
  const rows = snap.docs.map((d) => ({ ...d.data(), id: d.id }) as Row).filter((r) => visible(r.projectId) && (isSuper || r.requestedById === actor.id));
  const soSnaps = rows.length ? await adminDb().getAll(...[...new Set(rows.map((r) => r.soId as string))].map((id) => ref(orgId, COL.salesOrders, id))) : [];
  const soNumber = new Map(soSnaps.filter((s) => s.exists).map((s) => [s.id, s.get("number") as string]));
  return rows
    .sort((a, b) => ms(a.requestedAt) - ms(b.requestedAt))
    .map((r) => {
      const p = projects.get(r.projectId);
      return { id: r.id, requestNo: `Amendment #${r.requestNo}`, soId: r.soId, soNumber: soNumber.get(r.soId) ?? "—", href: `/sales-orders/${r.soId}`, project: { id: p?.id ?? r.projectId, code: p?.code ?? "—", name: p?.name ?? "" }, reason: r.reason, requestedBy: users.get(r.requestedById)?.fullName ?? "—", requestedAt: toDateReq(r.requestedAt).toISOString(), mine: isSuper };
    });
};

// ─────────────────────────── Document browser ───────────────────────────

export type OrgDocRow = { id: string; fileName: string; mimeType: string; sizeBytes: number; category: string; entityType: string; entityId: string; verificationStatus: "PENDING" | "VERIFIED" | "REJECTED"; version: number; uploadedBy: string; createdAt: string; project: { id: string; code: string } | null };

export async function listOrgDocuments(actor: Actor, q: { q?: string; projectId?: string; category?: string; entityType?: string; verification?: string; page: number }): Promise<{ total: number; page: number; pageSize: number; rows: OrgDocRow[] }> {
  const pageSize = 30;
  const orgId = actor.organizationId;
  let query = col(orgId, COL.attachments).where("deleted", "==", false);
  if (q.projectId) query = query.where("projectId", "==", q.projectId);
  const [snap, projects, users] = await Promise.all([query.orderBy("createdAt", "desc").limit(3000).get(), projectsById(orgId), usersById(orgId)]);
  const types = visibleAttachmentTypes(actor);
  const viewAll = can(actor, "projects.view_all");
  const visible = await scopeFilter(actor);
  const all = snap.docs.map((d) => ({ ...d.data(), id: d.id }) as Row);
  const superseded = new Set(all.map((r) => r.previousVersionId).filter(Boolean) as string[]);
  const rows = all.filter(
    (r) =>
      !superseded.has(r.id) &&
      types.has(r.entityType) &&
      (r.projectId ? viewAll || visible(r.projectId) : can(actor, "parties.view")) &&
      (!q.category || r.category === q.category) &&
      (!q.entityType || r.entityType === q.entityType) &&
      (!q.verification || (r.verificationStatus ?? "PENDING") === q.verification) &&
      (!q.q || has(r.fileName, q.q) || has(r.description, q.q)),
  );
  return {
    total: rows.length,
    page: q.page,
    pageSize,
    rows: rows.slice((q.page - 1) * pageSize, q.page * pageSize).map((r) => {
      const p = r.projectId ? projects.get(r.projectId) : undefined;
      return { id: r.id, fileName: r.fileName, mimeType: r.mimeType, sizeBytes: r.sizeBytes, category: r.category, entityType: r.entityType, entityId: r.entityId, verificationStatus: r.verificationStatus ?? "PENDING", version: r.version ?? 1, uploadedBy: users.get(r.uploadedById)?.fullName ?? "—", createdAt: toDateReq(r.createdAt).toISOString(), project: p ? { id: p.id, code: p.code } : null };
    }),
  };
}

// ─────────────────────────── Project command centre & order flow ───────────────────────────

const OPEN_RA = ["DRAFT", "INTERNAL_REVIEW", "SUBMITTED", "DISPUTED", "CLIENT_CERTIFIED"];
const CERT_RA = ["CLIENT_CERTIFIED", "INVOICED", "PARTIALLY_PAID", "PAID"];
const DRIVING = ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED", "CLOSED"];

/** KPIs, material status and attention items of one project, from Firestore. */
export async function projectCommandCenter(actor: Actor, projectId: string): Promise<ws.CommandCenter> {
  await assertProjectVisibleFs(actor, projectId);
  const orgId = actor.organizationId;
  const today = startOfToday().getTime();
  const rows = (c: CollectionName) => (can(actor, "po.view") || c !== COL.purchaseOrders ? projectRows2(orgId, c, projectId) : Promise.resolve([] as Row[]));
  const seeMoney = can(actor, "accounts.view");
  const [{ projectFinancials }, { listApprovals: listAp }, { getMrp }, parties, pos, grns, bills, challans] = await Promise.all([
    import("./finance"),
    import("./approvals"),
    import("@/modules/planning/service"),
    partiesById(orgId),
    rows(COL.purchaseOrders),
    can(actor, "grn.view") ? projectRows2(orgId, COL.grns, projectId) : Promise.resolve([] as Row[]),
    can(actor, "bills.view") ? projectRows2(orgId, COL.supplierBills, projectId) : Promise.resolve([] as Row[]),
    can(actor, "grn.view") ? projectRows2(orgId, COL.challans, projectId) : Promise.resolve([] as Row[]),
  ]);
  const [fin, approvals, shortages] = await Promise.all([
    seeMoney ? projectFinancials(orgId, [projectId]).then((m) => m.get(projectId)!) : Promise.resolve(null),
    can(actor, "approvals.view") ? listAp(actor, { projectId }) : Promise.resolve([]),
    can(actor, "mrp.view") ? getMrp(actor, { projectId, view: "all" }).then((m) => m.rows.filter((r) => Number(r.toOrder) > 0).length) : Promise.resolve(null),
  ]);
  const overduePos = pos.filter((p) => OPEN_PO.includes(p.status) && p.expectedDate && ms(p.expectedDate) < today).sort((a, b) => ms(a.expectedDate) - ms(b.expectedDate)).slice(0, 10);
  const openPoCount = pos.filter((p) => OPEN_PO.includes(p.status)).length;
  const grnsToPost = grns.filter((g) => g.status === "SUBMITTED").slice(0, 10);
  const billExceptions = bills.filter((b) => b.matchStatus === "EXCEPTION" && ["DRAFT", "PENDING_APPROVAL"].includes(b.status)).slice(0, 10);
  const transitLate = challans.filter((c) => c.status === "DISPATCHED" && c.expectedDate && ms(c.expectedDate) < today).slice(0, 10);
  const nameOf = (id: string) => parties.get(id)?.name ?? "—";
  const attention: ws.AttentionItem[] = [];
  for (const a of approvals) attention.push({ key: `ap-${a.id}`, tone: "warn", title: `${a.action}: ${a.number}`, detail: `Waiting to be finalized${a.party ? ` · ${a.party}` : ""}`, href: a.href });
  for (const p of overduePos) attention.push({ key: `po-${p.id}`, tone: "bad", title: `Delivery overdue: ${p.number}`, detail: `${nameOf(p.partyId)} · expected ${iso(p.expectedDate)!.slice(0, 10)}`, href: `/purchase-orders/${p.id}` });
  for (const c of transitLate) attention.push({ key: `ch-${c.id}`, tone: "bad", title: `Transfer not received: ${c.number}`, detail: `In transit since ${iso(c.dispatchDate)?.slice(0, 10) ?? "—"}`, href: `/challans/${c.id}` });
  for (const b of billExceptions) attention.push({ key: `sb-${b.id}`, tone: "bad", title: `Bill mismatch: ${b.number}`, detail: `${nameOf(b.partyId)} · invoice ${b.supplierInvoiceNo} does not match the PO / receipts`, href: `/supplier-bills/${b.id}` });
  if (shortages) attention.push({ key: "mrp", tone: "warn", title: `${shortages} material shortage${shortages === 1 ? "" : "s"} still to order`, detail: "Open material planning to request rates or create a purchase order for the shortfall.", href: `/projects/${projectId}?tab=planning&status=SHORT` });
  return { financials: fin, material: { openPos: openPoCount, overduePos: overduePos.length, grnsToPost: grnsToPost.length, shortages: shortages ?? 0, transitLate: transitLate.length }, approvals, attention } as ws.CommandCenter;
}

async function projectRows2(orgId: string, c: CollectionName, projectId: string): Promise<Row[]> {
  const snap = await col(orgId, c).where("projectId", "==", projectId).get();
  return snap.docs.map((d) => ({ ...d.data(), id: d.id }));
}

/** The order-flow steps of one project: live counts from Firestore, steps built by the shared `flowSteps`. */
export async function projectOrderFlow(actor: Actor, projectId: string, build: typeof ws.flowSteps): Promise<ws.FlowStep[]> {
  await assertProjectVisibleFs(actor, projectId);
  const orgId = actor.organizationId;
  const rows = (perm: Parameters<typeof can>[1], c: CollectionName) => (can(actor, perm) ? projectRows2(orgId, c, projectId) : Promise.resolve([] as Row[]));
  const { getMrp } = await import("@/modules/planning/service");
  const [quotes, cpos, sos, reqs, rfqs, pos, grns, challans, ras, pays, shortages] = await Promise.all([
    rows("so.view", COL.clientQuotations),
    rows("cpo.view", COL.clientPos),
    rows("so.view", COL.salesOrders),
    rows("mrp.view", COL.requirements),
    rows("rfq.view", COL.rfqs),
    rows("po.view", COL.purchaseOrders),
    rows("grn.view", COL.grns),
    rows("grn.view", COL.challans),
    rows("rabill.view", COL.raBills),
    rows("payments.view", COL.payments),
    can(actor, "mrp.view") ? getMrp(actor, { projectId, view: "all" }).then((m) => m.rows.filter((r) => Number(r.toOrder) > 0).length) : Promise.resolve(0),
  ]);
  const n = (list: Row[], f: (r: Row) => boolean) => list.filter(f).length;
  const internal = (r: Row) => ["ISSUE_TO_SITE", "SITE_TO_SITE"].includes(r.type);
  const firstSo = [...sos].filter((s) => DRIVING.includes(s.status)).sort((a, b) => String(a.orderDate).localeCompare(String(b.orderDate)))[0];
  return build(actor, projectId, {
    quoteAll: n(quotes, (r) => r.status !== "CANCELLED"),
    cpoAll: n(cpos, (r) => r.status !== "CANCELLED"),
    cpoActive: n(cpos, (r) => ["ACTIVE", "COMPLETED", "CLOSED"].includes(r.status)),
    soAll: n(sos, (r) => r.status !== "CANCELLED"),
    soApproved: n(sos, (r) => DRIVING.includes(r.status)),
    soPending: n(sos, (r) => ["DRAFT", "PENDING_APPROVAL", "REJECTED"].includes(r.status)),
    reqOpen: n(reqs, (r) => r.status === "OPEN"),
    shortages,
    rfqAll: n(rfqs, (r) => r.status !== "CANCELLED"),
    poAll: n(pos, (r) => !["CANCELLED", "REJECTED"].includes(r.status)),
    poOpen: n(pos, (r) => OPEN_PO.includes(r.status)),
    supplierGrns: n(grns, (r) => r.status === "POSTED" && !!r.poId),
    grnToConfirm: n(grns, (r) => ["DRAFT", "SUBMITTED"].includes(r.status)),
    issueAll: n(challans, (r) => internal(r) && !["CANCELLED", "DRAFT"].includes(r.status)),
    inTransit: n(challans, (r) => internal(r) && ["DISPATCHED", "PARTIALLY_RECEIVED"].includes(r.status)),
    siteGrns: n(grns, (r) => r.status === "POSTED" && !!r.challanId),
    delivAll: n(challans, (r) => r.type === "CLIENT_DELIVERY" && !["CANCELLED", "DRAFT"].includes(r.status)),
    raAll: n(ras, (r) => r.status !== "CANCELLED"),
    raOpen: n(ras, (r) => OPEN_RA.includes(r.status)),
    raCertified: n(ras, (r) => CERT_RA.includes(r.status)),
    raUnpaid: n(ras, (r) => ["CLIENT_CERTIFIED", "INVOICED", "PARTIALLY_PAID"].includes(r.status)),
    rcpAll: n(pays, (r) => r.direction === "IN" && r.status === "POSTED" && !r.refundOfId),
    firstSo: can(actor, "so.view") && firstSo ? { id: firstSo.id, partyId: firstSo.partyId, clientPoId: firstSo.clientPoId ?? null } : null,
  });
}
