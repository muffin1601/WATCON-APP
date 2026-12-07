import "server-only";
import { can, type Actor, type PermissionKey } from "@/lib/permissions/definitions";
import type { ApprovalItem } from "./approvals";
import type { ProjectFinancials } from "./finance-core";
import * as fs from "./workspace.fs";

/**
 * Read-only views behind the project workspace: one project, every commercial document type.
 * The project's visibility is asserted first (invisible → 404), and every query is filtered
 * to that project, so module records follow the same project scoping as their own pages.
 */

export type DocKind = "pr" | "rfq" | "po" | "grn" | "challan" | "bill" | "payment" | "note" | "cpo" | "so" | "rabill" | "receipt";

export type DocRow = {
  id: string;
  number: string;
  href: string;
  date: string | null;
  title: string | null;
  party: string | null;
  status: string;
  amount: string | null;
  secondary: string | null;
  overdue: boolean;
};

type KindDef = {
  label: string;
  plural: string;
  view: PermissionKey;
  create: PermissionKey | null;
  path: string;
  newHref: ((projectId: string) => string) | null;
  newLabel: string | null;
  about: string;
};

export const DOC_KINDS: Record<DocKind, KindDef> = {
  pr: { label: "Requisition", plural: "Purchase requisitions", view: "pr.view", create: "pr.create", path: "/purchase-requisitions", newHref: (p) => `/purchase-requisitions/new?projectId=${p}`, newLabel: "New requisition", about: "Site and store requests for material. Once approved, purchasing gets rates or raises a purchase order." },
  rfq: { label: "Rate enquiry", plural: "Rate enquiries", view: "rfq.view", create: "rfq.manage", path: "/rate-enquiries", newHref: (p) => `/rate-enquiries/new?projectId=${p}`, newLabel: "New rate enquiry", about: "Ask several suppliers for prices, compare quotations side by side and award the best offer." },
  po: { label: "Purchase order", plural: "Purchase orders", view: "po.view", create: "po.create", path: "/purchase-orders", newHref: (p) => `/purchase-orders/new?projectId=${p}`, newLabel: "New purchase order", about: "Orders placed on suppliers for this project. Approved orders appear as pending deliveries at site." },
  grn: { label: "Site receipt", plural: "Site receipts (GRN)", view: "grn.view", create: "grn.create", path: "/site-receipts", newHref: (p) => `/site-receipts?projectId=${p}`, newLabel: "Receive material", about: "Material received at site against a purchase order or transfer — with photos, signed challan and accepted / rejected quantities." },
  challan: { label: "Challan", plural: "Delivery challans", view: "grn.view", create: "stock.transfer", path: "/challans", newHref: (p) => `/challans/new?projectId=${p}`, newLabel: "New challan", about: "Material moved from the warehouse or another site to this project, returned to store or supplier, or delivered to the client." },
  bill: { label: "Supplier bill", plural: "Supplier bills", view: "bills.view", create: "bills.manage", path: "/supplier-bills", newHref: (p) => `/supplier-bills/new?projectId=${p}`, newLabel: "Enter supplier bill", about: "Supplier invoices for this project, matched against the purchase order and site receipts before payment." },
  payment: { label: "Payment", plural: "Supplier payments", view: "payments.view", create: "payments.manage", path: "/payments", newHref: (p) => `/payments/new?direction=OUT&projectId=${p}`, newLabel: "Record payment", about: "Money paid to suppliers for this project. Unallocated amounts are kept as supplier advances." },
  note: { label: "Note", plural: "Credit / debit notes", view: "bills.view", create: "bills.manage", path: "/notes", newHref: (p) => `/notes/new?projectId=${p}`, newLabel: "New note", about: "Adjustments to supplier bills (supplier invoices — price differences, returns or short supplies." },
  cpo: { label: "Client PO", plural: "Client purchase orders", view: "cpo.view", create: "cpo.manage", path: "/client-pos", newHref: (p) => `/client-pos/new?projectId=${p}`, newLabel: "New client PO", about: "The client's order or contract for this project — the ceiling for everything that can be billed." },
  so: { label: "Sales order", plural: "Sales orders", view: "so.view", create: "so.manage", path: "/sales-orders", newHref: (p) => `/sales-orders/new?projectId=${p}`, newLabel: "New sales order", about: "Supply orders drawn from the client PO. They drive deliveries to the client and supply invoices." },
  rabill: { label: "Running bill", plural: "Running bills (RA)", view: "rabill.view", create: "rabill.manage", path: "/running-bills", newHref: (p) => `/running-bills/new?projectId=${p}`, newLabel: "New running bill", about: "Periodic bills of work done, claimed against the client PO and certified by the client." },
  receipt: { label: "Receipt", plural: "Client receipts", view: "payments.view", create: "payments.manage", path: "/payments", newHref: (p) => `/payments/new?direction=IN&projectId=${p}`, newLabel: "Record receipt", about: "Money received from the client for this project, allocated to invoices. TDS deducted by the client counts as received." },
};

export const DOC_PAGE_SIZE = 25;

/** Status values per document kind (for the tab status filter). */
export const DOC_STATUSES: Record<DocKind, string[]> = {
  pr: ["DRAFT", "SUBMITTED", "APPROVED", "REJECTED", "PARTIALLY_ORDERED", "ORDERED", "CLOSED", "CANCELLED"],
  rfq: ["DRAFT", "SENT", "RESPONSES_IN", "AWARD_PENDING", "AWARDED", "CLOSED", "CANCELLED"],
  po: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED", "CLOSED", "CANCELLED"],
  grn: ["DRAFT", "SUBMITTED", "POSTED", "REJECTED", "CANCELLED", "REVERSED"],
  challan: ["DRAFT", "DISPATCHED", "PARTIALLY_RECEIVED", "RECEIVED", "DELIVERED", "CLOSED", "CANCELLED"],
  bill: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED", "PARTIALLY_PAID", "PAID", "CANCELLED"],
  payment: ["POSTED", "CANCELLED"],
  receipt: ["POSTED", "CANCELLED"],
  note: ["DRAFT", "APPROVED", "CANCELLED"],
  cpo: ["DRAFT", "PENDING_APPROVAL", "ACTIVE", "REJECTED", "COMPLETED", "CLOSED", "CANCELLED"],
  so: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED", "PARTIALLY_FULFILLED", "FULFILLED", "CLOSED", "CANCELLED"],
  rabill: ["DRAFT", "INTERNAL_REVIEW", "SUBMITTED", "CLIENT_CERTIFIED", "DISPUTED", "INVOICED", "PARTIALLY_PAID", "PAID", "CANCELLED"],
};

/** What counts as "needs action" per kind, shown as a badge on the tab (e.g. "3 to finalize"). */
export const DOC_PENDING: Partial<Record<DocKind, { statuses: string[]; label: string }>> = {
  pr: { statuses: ["DRAFT", "SUBMITTED"], label: "to finalize" },
  rfq: { statuses: ["AWARD_PENDING"], label: "award to confirm" },
  po: { statuses: ["DRAFT", "PENDING_APPROVAL"], label: "to finalize" },
  grn: { statuses: ["DRAFT", "SUBMITTED"], label: "to confirm" },
  challan: { statuses: ["DISPATCHED"], label: "in transit" },
  bill: { statuses: ["DRAFT", "PENDING_APPROVAL"], label: "to finalize" },
  note: { statuses: ["DRAFT"], label: "drafts" },
  cpo: { statuses: ["DRAFT", "PENDING_APPROVAL"], label: "to finalize" },
  so: { statuses: ["DRAFT", "PENDING_APPROVAL"], label: "to confirm" },
  rabill: { statuses: ["DRAFT", "INTERNAL_REVIEW"], label: "to submit" },
};

export type DocListQuery = { q?: string; status?: string; page?: number; pageSize?: number };
export type DocPage = { rows: DocRow[]; total: number; page: number; pageSize: number };

/** One project's documents of one kind: search, status filter and pagination (newest first). */
export const listProjectDocs = (actor: Actor, projectId: string, kind: DocKind, query: DocListQuery = {}): Promise<DocPage> =>
  fs.listProjectDocs(actor, projectId, kind, query, { DOC_KINDS, DOC_STATUSES, DOC_PAGE_SIZE });

export type DocCount = { total: number; pending: number; pendingLabel: string | null };

/** Per-kind totals and "needs action" counts for the tab badges (only kinds the actor may view). */
export const projectDocCounts = (actor: Actor, projectId: string): Promise<Partial<Record<DocKind, DocCount>>> =>
  fs.projectDocCounts(actor, projectId, { DOC_KINDS, DOC_PENDING });

export type AttentionItem = { key: string; tone: "bad" | "warn" | "info"; title: string; detail: string; href: string };

export type CommandCenter = {
  financials: ProjectFinancials | null;
  material: { openPos: number; overduePos: number; grnsToPost: number; shortages: number; transitLate: number };
  approvals: ApprovalItem[];
  attention: AttentionItem[];
};

/** Command-center data for one project: financial KPIs, material status and what needs attention. */
export const projectCommandCenter = (actor: Actor, projectId: string): Promise<CommandCenter> => fs.projectCommandCenter(actor, projectId);

/** Project team (manager + members) for the Team tab. */
export type ProjectTeam = {
  manager: { id: string; fullName: string; designation: string | null; role: { name: string } } | null;
  members: { addedAt: Date; user: { id: string; fullName: string; designation: string | null; employeeCode: string | null; status: string; role: { name: string } } }[];
};

export type FlowStep = {
  n: number;
  key: string;
  title: string;
  summary: string;
  state: "done" | "active" | "todo";
  tab: string;
  action: { label: string; href: string } | null;
  /** Optional step (shown, but never picked as "Next"). */
  optional?: boolean;
};

/**
 * The project's order flow (simplified workflow): optional client quotation / PO → sales order →
 * material planning → rates & purchase orders → receive material → issue to site (+ site receipt) →
 * running bills → client payments. Requisitions are optional and not a step. Each step
 * shows live counts and the next action the user can take (only actions they hold the permission for).
 */
export const projectOrderFlow = (actor: Actor, projectId: string): Promise<FlowStep[]> => fs.projectOrderFlow(actor, projectId, flowSteps);

export type FlowCounts = { quoteAll: number; cpoAll: number; cpoActive: number; soAll: number; soApproved: number; soPending: number; reqOpen: number; shortages: number; rfqAll: number; poAll: number; poOpen: number; supplierGrns: number; grnToConfirm: number; issueAll: number; inTransit: number; siteGrns: number; delivAll: number; raAll: number; raOpen: number; raCertified: number; raUnpaid: number; rcpAll: number; firstSo: { id: string; partyId: string; clientPoId: string | null } | null };

/** Builds the order-flow steps from live counts (shared by the PostgreSQL and Firestore backends). */
export function flowSteps(actor: Actor, projectId: string, c: FlowCounts): FlowStep[] {
  const { quoteAll, cpoAll, cpoActive, soAll, soApproved, soPending, reqOpen, shortages, rfqAll, poAll, poOpen, supplierGrns, grnToConfirm, issueAll, inTransit, siteGrns, delivAll, raAll, raOpen, raCertified, raUnpaid, rcpAll, firstSo } = c;
  const q = `projectId=${projectId}`;
  const tab = (t: string, extra = "") => `/projects/${projectId}?tab=${t}${extra}`;
  const act = (perm: PermissionKey, label: string, href: string) => (can(actor, perm) ? { label, href } : null);
  const plural = (n: number, s: string, many = `${s}s`) => `${n} ${n === 1 ? s : many}`;
  const state = (done: boolean, started: boolean): FlowStep["state"] => (done ? "done" : started ? "active" : "todo");
  const received = supplierGrns + siteGrns;
  const billable = !!firstSo;

  return [
    {
      n: 1, key: "contract", title: "Client quotation / PO", tab: "client-pos", optional: true,
      state: state(cpoActive > 0, quoteAll + cpoAll > 0),
      summary: quoteAll || cpoAll ? `${plural(quoteAll, "quotation")} · ${plural(cpoAll, "client PO")}${cpoAll && !cpoActive ? " · not finalized" : ""}` : "Optional — record the client's quotation or PO, or start directly with the sales order.",
      action: cpoAll ? act("cpo.view", "View client POs", tab("client-pos")) : act("cpo.manage", "Add client PO", `/client-pos/new?${q}`) ?? act("so.manage", "New quotation", `/quotations/new?${q}`),
    },
    { n: 2, key: "so", title: "Sales order", tab: "sales-orders", state: state(soApproved > 0, soAll > 0), summary: soAll ? `${plural(soApproved, "confirmed order")}${soPending ? ` · ${soPending} to confirm` : ""}` : "Start here: record what the client has ordered.", action: soAll ? act("so.view", soPending ? "Confirm sales order" : "View sales orders", tab("sales-orders")) : act("so.manage", "Create sales order", `/sales-orders/new?${q}`) },
    { n: 3, key: "planning", title: "Material planning", tab: "planning", state: state(reqOpen > 0 && shortages === 0, reqOpen > 0), summary: reqOpen ? `${plural(reqOpen, "material line")}${shortages ? ` · ${shortages} still to order` : " · all covered"}` : "Material needs appear here once the sales order is confirmed.", action: act("mrp.view", shortages ? "Order shortages" : "Open planning", tab("planning", shortages ? "&status=TO_ORDER" : "")) },
    { n: 4, key: "po", title: "Rates & purchase orders", tab: "purchase-orders", state: state(poAll > 0 && reqOpen > 0 && shortages === 0, poAll + rfqAll > 0), summary: poAll || rfqAll ? `${plural(rfqAll, "rate enquiry", "rate enquiries")} · ${plural(poAll, "PO")}${poOpen ? ` · ${poOpen} awaiting delivery` : ""}` : "Ask suppliers for rates (optional) or order directly from planning. Stock already in the warehouse can be issued without buying.", action: shortages ? act("po.create", "Order from planning", tab("planning", "&status=TO_ORDER")) : act("po.view", "View purchase orders", tab("purchase-orders")) },
    { n: 5, key: "grn", title: "Receive material", tab: "site-receipts", state: state(supplierGrns > 0 && poOpen === 0 && grnToConfirm === 0, supplierGrns + grnToConfirm > 0), summary: supplierGrns || grnToConfirm || poOpen ? `${plural(supplierGrns, "receipt")} confirmed${poOpen ? ` · ${poOpen} PO${poOpen === 1 ? "" : "s"} awaiting delivery` : ""}${grnToConfirm ? ` · ${grnToConfirm} to finish (add proof)` : ""}` : "Receive supplier deliveries against the PO, with photos and the supplier challan.", action: act("grn.create", grnToConfirm ? "Finish receipts" : "Receive material", grnToConfirm ? `/site-receipts?${q}&status=DRAFT` : `/site-receipts?${q}`) },
    { n: 6, key: "issue", title: "Issue to site", tab: "challans", state: state(issueAll > 0 && inTransit === 0 && shortages === 0, issueAll + delivAll > 0), summary: issueAll || delivAll ? `${plural(issueAll, "site challan")}${inTransit ? ` · ${inTransit} in transit` : ""} · ${plural(siteGrns, "site receipt")} confirmed${delivAll ? ` · ${plural(delivAll, "client delivery", "client deliveries")}` : ""}` : "Issue material from stock to the site with a challan; the site confirms receipt with proof.", action: inTransit ? act("grn.create", "Confirm site receipt", tab("site-receipts")) : act("stock.transfer", "Issue material to site", `/projects/${projectId}/issue`) },
    { n: 7, key: "billing", title: "Running bills", tab: "running-bills", state: state(raAll > 0 && raOpen === 0, raAll > 0), summary: raAll ? `${plural(raAll, "running bill")}${raOpen ? ` · ${raOpen} in progress` : ""}` : received ? "Bill the delivered material at sales-order rates." : "Running bills are generated from delivered material.", action: billable ? act("rabill.manage", "Generate running bill", `/running-bills/new?soId=${firstSo!.id}`) : act("rabill.view", "View running bills", tab("running-bills")) },
    { n: 8, key: "payments", title: "Client payments", tab: "accounts", state: state(raCertified > 0 && raUnpaid === 0 && rcpAll > 0, rcpAll > 0), summary: rcpAll || raUnpaid ? `${plural(rcpAll, "payment")} received${raUnpaid ? ` · ${plural(raUnpaid, "running bill")} unpaid` : ""}` : "Record advances and payments — they settle running bills automatically.", action: firstSo ? act("payments.manage", "Record client payment", `/payments/new?direction=IN&${q}&partyId=${firstSo.partyId}`) : act("accounts.view", "Project accounts", tab("accounts")) },
  ];
}
