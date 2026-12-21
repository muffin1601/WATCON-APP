import "server-only";
import type { DocumentData, Query } from "firebase-admin/firestore";
import { DOC_TYPES, fiscalYearOf } from "@/lib/doc-numbering";
import { can, type Actor, type PermissionKey } from "@/lib/permissions/definitions";
import { SHOW_DEPARTMENTS, SHOW_TASKS } from "@/lib/features";
import { departmentsById, memberVisible, projectsById, projectVisible, usersById, visibleTasks } from "@/lib/firebase/masters";
import { COL, type CollectionName } from "@/lib/firebase/paths";
import { col, has } from "@/lib/firebase/store";
import { itemBrandsById, partiesById } from "@/modules/commercial/core.fs";
import type { SearchHit } from "./service.types";

/**
 * Business documents searchable by number. `prefix` is the default numbering prefix (used to turn "12" into
 * "SO/2026-27/0012"); `refField` is a second reference people type (the client's PO number, the supplier's
 * invoice number). Each type needs its module's view permission; project documents also need the project to be
 * visible to the user.
 */
type DocSpec = { col: CollectionName; label: string | ((d: DocumentData) => string); prefixes: string[]; perm: PermissionKey; path: string; refField?: string };
const DOCS: DocSpec[] = [
  { col: COL.salesOrders, label: "Sales order", prefixes: [DOC_TYPES.SO.prefix], perm: "so.view", path: "/sales-orders" },
  { col: COL.clientQuotations, label: "Quotation", prefixes: [DOC_TYPES.QT.prefix], perm: "so.view", path: "/quotations" },
  { col: COL.clientPos, label: "Client PO", prefixes: [DOC_TYPES.CPO.prefix], perm: "cpo.view", path: "/client-pos", refField: "clientPoNumber" },
  { col: COL.rfqs, label: "Rate enquiry", prefixes: [DOC_TYPES.RFQ.prefix], perm: "rfq.view", path: "/rate-enquiries" },
  { col: COL.purchaseOrders, label: "Purchase order", prefixes: [DOC_TYPES.PO.prefix], perm: "po.view", path: "/purchase-orders" },
  { col: COL.grns, label: "Material receipt", prefixes: [DOC_TYPES.GRN.prefix], perm: "grn.view", path: "/site-receipts" },
  { col: COL.challans, label: "Challan", prefixes: [DOC_TYPES.DC.prefix], perm: "grn.view", path: "/challans" },
  { col: COL.raBills, label: "Running bill", prefixes: [DOC_TYPES.RAB.prefix], perm: "rabill.view", path: "/running-bills" },
  { col: COL.invoiceRecords, label: "Tally invoice", prefixes: [], perm: "invoice.view", path: "/invoice-records" },
  { col: COL.supplierBills, label: "Supplier bill", prefixes: [DOC_TYPES.SB.prefix], perm: "bills.view", path: "/supplier-bills", refField: "supplierInvoiceNo" },
  { col: COL.payments, label: (d) => (d.direction === "IN" ? "Client receipt" : "Supplier payment"), prefixes: [DOC_TYPES.PAY.prefix, DOC_TYPES.RCPT.prefix], perm: "payments.view", path: "/payments" },
];

const PER_TYPE = 4;
const END = "";

/** Global header search on Firestore. */
export async function globalSearch(actor: Actor, raw: string): Promise<SearchHit[]> {
  const q = raw.trim().slice(0, 100);
  // Two characters minimum, except a bare document number ("7" → SO/2026-27/0007).
  if (q.length < 2 && !/^\d$/.test(q)) return [];
  const org = actor.organizationId;
  // A single digit would match half of every name and code: look up document numbers only.
  if (q.length < 2) return searchDocuments(actor, q, await projectsById(org));
  const [projects, tasks, users, departments] = await Promise.all([projectsById(org), SHOW_TASKS ? visibleTasks(actor) : Promise.resolve([]), usersById(org), departmentsById(org)]);
  const projectHits = [...projects.values()].filter((p) => projectVisible(actor, p) && (has(p.name, q) || has(p.code, q) || has(p.siteAddress, q))).slice(0, 5);
  const taskHits = tasks.filter((t) => has(t.title, q) || has(t.code, q)).slice(0, 6);
  const memberHits = [...users.values()].filter((u) => memberVisible(actor, u) && (has(u.fullName, q) || has(u.employeeCode, q) || has(u.email, q))).slice(0, 5);
  const deptHits = !SHOW_DEPARTMENTS ? [] : [...departments.values()].filter((d) => has(d.name, q) || has(d.code, q)).slice(0, 4);
  const [docHits, partyHits, itemHits] = await Promise.all([searchDocuments(actor, q, projects), searchParties(actor, q), searchItems(actor, q)]);
  return [
    ...projectHits.map((p) => ({ type: "project" as const, id: p.id, title: p.name, subtitle: `${p.code} · ${p.siteAddress}`, href: `/projects/${p.id}` })),
    ...docHits,
    ...taskHits.map((t) => ({ type: "task" as const, id: t.id, title: t.title, subtitle: `${t.code} · ${projects.get(t.projectId)?.name ?? ""}`, href: `/tasks/${t.id}` })),
    ...partyHits,
    ...itemHits,
    ...memberHits.map((m) => ({ type: "member" as const, id: m.id, title: m.fullName, subtitle: `${m.employeeCode}${m.designation ? ` · ${m.designation}` : ""}`, href: `/team-members/${m.id}` })),
    ...deptHits.map((d) => ({ type: "department" as const, id: d.id, title: d.name, subtitle: d.code, href: `/departments/${d.id}` })),
  ];
}

/**
 * Documents by number, with only small indexed queries (never a collection scan):
 *  - what was typed as the start of the number ("PO/2026", "WAT/245" for a Tally number);
 *  - digits only ("12") → the number in this and last financial year ("PO/2026-27/0012");
 *  - the start of the client's PO number / the supplier's invoice number.
 */
async function searchDocuments(actor: Actor, q: string, projects: Awaited<ReturnType<typeof projectsById>>): Promise<SearchHit[]> {
  const specs = DOCS.filter((s) => can(actor, s.perm));
  if (!specs.length) return [];
  const upper = q.toUpperCase();
  const digits = /^\d{1,6}$/.test(q) ? Number(q) : null;
  const now = new Date();
  const fys = [fiscalYearOf(now), fiscalYearOf(new Date(Date.UTC(now.getUTCFullYear() - 1, now.getUTCMonth(), 1)))];
  const parties = await partiesById(actor.organizationId);
  const perSpec = await Promise.all(
    specs.map(async (s) => {
      const c = col(actor.organizationId, s.col);
      const queries: Query[] = [];
      const prefix = (field: string, v: string) => c.where(field, ">=", v).where(field, "<=", v + END).limit(PER_TYPE);
      queries.push(prefix("number", upper));
      if (upper !== q) queries.push(prefix("number", q));
      if (digits !== null && digits > 0 && s.prefixes.length) {
        const exact = s.prefixes.flatMap((p) => fys.map((fy) => `${p}/${fy}/${String(digits).padStart(4, "0")}`));
        queries.push(c.where("number", "in", exact.slice(0, 30)).limit(PER_TYPE));
      }
      if (s.refField) {
        queries.push(prefix(s.refField, q));
        if (upper !== q) queries.push(prefix(s.refField, upper));
      }
      const snaps = await Promise.all(queries.map((x) => x.get().catch(() => null)));
      const seen = new Map<string, DocumentData>();
      for (const snap of snaps) for (const d of snap?.docs ?? []) if (!seen.has(d.id)) seen.set(d.id, { ...d.data(), id: d.id });
      return [...seen.values()]
        .filter((d) => d.deleted !== true && (!d.projectId || (projects.get(d.projectId) && projectVisible(actor, projects.get(d.projectId)!))))
        .slice(0, PER_TYPE)
        .map((d): SearchHit => {
          const label = typeof s.label === "function" ? s.label(d) : s.label;
          const project = d.projectId ? projects.get(d.projectId)?.code : null;
          const party = d.partyId ? parties.get(d.partyId)?.name : (d.partyName as string | undefined);
          const ref = s.refField && d[s.refField] ? `${s.refField === "clientPoNumber" ? "client PO" : "invoice"} ${d[s.refField]}` : null;
          return { type: "document", id: `${s.col}-${d.id}`, title: String(d.number ?? ""), subtitle: [label, project, party, ref, d.status ? String(d.status).replace(/_/g, " ").toLowerCase() : null].filter(Boolean).join(" · "), href: `${s.path}/${d.id}` };
        });
    }),
  );
  return perSpec.flat().slice(0, 12);
}

/** Clients and suppliers by name, code or GSTIN (cached party master). */
async function searchParties(actor: Actor, q: string): Promise<SearchHit[]> {
  if (!can(actor, "parties.view")) return [];
  const parties = await partiesById(actor.organizationId);
  return [...parties.values()]
    .filter((p) => has(p.name, q) || has(p.code, q) || has(p.gstin ?? "", q))
    .slice(0, 5)
    .map((p) => ({ type: "party" as const, id: p.id, title: p.name, subtitle: [p.isClient && p.isSupplier ? "Client & supplier" : p.isClient ? "Client" : "Supplier", p.code, p.gstin].filter(Boolean).join(" · "), href: `/parties/${p.id}` }));
}

/** Items by name or code (cached item master; one hit per item, brands listed). */
async function searchItems(actor: Actor, q: string): Promise<SearchHit[]> {
  if (!can(actor, "items.view")) return [];
  const ibs = await itemBrandsById(actor.organizationId);
  const byItem = new Map<string, { id: string; name: string; code: string; brands: string[] }>();
  for (const ib of ibs.values()) {
    if (!(has(ib.item.name, q) || has(ib.item.code, q) || has(ib.brand.name, q))) continue;
    const e = byItem.get(ib.itemId) ?? { id: ib.itemId, name: ib.item.name, code: ib.item.code, brands: [] };
    e.brands.push(ib.brand.name);
    byItem.set(ib.itemId, e);
  }
  return [...byItem.values()].slice(0, 5).map((i) => ({ type: "item" as const, id: i.id, title: i.name, subtitle: `${i.code} · ${i.brands.slice(0, 3).join(", ")}${i.brands.length > 3 ? "…" : ""}`, href: `/items/${i.id}` }));
}
