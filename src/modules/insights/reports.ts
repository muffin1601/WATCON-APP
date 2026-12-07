import "server-only";
import { z } from "zod";
import { ForbiddenError, NotFoundError } from "@/lib/errors";
import { can, type Actor, type PermissionKey } from "@/lib/permissions/definitions";
import { FS_REPORTS } from "./reports.fs";

/**
 * Commercial reports. Every report requires `reports.commercial` plus the owning module's view
 * permission, and rows are always limited to projects the actor can see. The same definitions
 * feed the on-screen table and the CSV export, so both always agree.
 */

export type ColType = "text" | "money" | "qty" | "date" | "int";
export type Column = { key: string; label: string; type: ColType };
export type ReportRow = Record<string, string | number | null> & { _href?: string | null };

export const reportFilters = z.object({
  projectId: z.string().uuid().optional().catch(undefined),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().catch(undefined),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().catch(undefined),
});
export type ReportFilters = z.infer<typeof reportFilters>;

type Def = {
  key: string;
  title: string;
  description: string;
  permission: PermissionKey;
  dated: boolean;
  columns: Column[];
};

export const REPORTS: Def[] = [
  {
    key: "po-register",
    title: "Purchase order register",
    description: "All purchase orders with value, delivery date and receipt progress.",
    permission: "po.view",
    dated: true,
    columns: [
      { key: "number", label: "PO", type: "text" }, { key: "date", label: "Date", type: "date" }, { key: "project", label: "Project", type: "text" }, { key: "supplier", label: "Supplier", type: "text" },
      { key: "status", label: "Status", type: "text" }, { key: "expected", label: "Expected", type: "date" }, { key: "taxable", label: "Taxable", type: "money" }, { key: "total", label: "Total", type: "money" }, { key: "receivedPct", label: "Received %", type: "int" },
    ],
  },
  {
    key: "pending-deliveries",
    title: "Pending deliveries",
    description: "Open purchase order lines not yet fully accepted at site, with days overdue.",
    permission: "po.view",
    dated: false,
    columns: [
      { key: "po", label: "PO", type: "text" }, { key: "project", label: "Project", type: "text" }, { key: "supplier", label: "Supplier", type: "text" }, { key: "item", label: "Item", type: "text" }, { key: "brand", label: "Brand", type: "text" },
      { key: "ordered", label: "Ordered", type: "qty" }, { key: "accepted", label: "Accepted", type: "qty" }, { key: "pending", label: "Pending", type: "qty" }, { key: "unit", label: "Unit", type: "text" }, { key: "expected", label: "Expected", type: "date" }, { key: "overdueDays", label: "Days overdue", type: "int" },
    ],
  },
  {
    key: "grn-register",
    title: "Site receipt (GRN) register",
    description: "Material receipts with received, accepted and rejected quantities.",
    permission: "grn.view",
    dated: true,
    columns: [
      { key: "number", label: "GRN", type: "text" }, { key: "date", label: "Date", type: "date" }, { key: "project", label: "Project", type: "text" }, { key: "location", label: "Location", type: "text" }, { key: "supplier", label: "Supplier", type: "text" },
      { key: "against", label: "Against", type: "text" }, { key: "status", label: "Status", type: "text" }, { key: "received", label: "Received", type: "qty" }, { key: "accepted", label: "Accepted", type: "qty" }, { key: "rejected", label: "Rejected / damaged", type: "qty" },
    ],
  },
  {
    key: "supplier-bills",
    title: "Supplier bills & ageing",
    description: "Supplier bills with TDS, payments, outstanding and how long they are overdue.",
    permission: "bills.view",
    dated: true,
    columns: [
      { key: "number", label: "Bill", type: "text" }, { key: "invoiceNo", label: "Supplier invoice", type: "text" }, { key: "date", label: "Invoice date", type: "date" }, { key: "due", label: "Due", type: "date" }, { key: "project", label: "Project", type: "text" }, { key: "supplier", label: "Supplier", type: "text" },
      { key: "status", label: "Status", type: "text" }, { key: "match", label: "Match", type: "text" }, { key: "total", label: "Total", type: "money" }, { key: "tds", label: "TDS", type: "money" }, { key: "netPayable", label: "Net payable", type: "money" }, { key: "paid", label: "Paid / adjusted", type: "money" }, { key: "outstanding", label: "Outstanding", type: "money" }, { key: "ageing", label: "Ageing", type: "text" },
    ],
  },
  {
    key: "payments",
    title: "Payments & receipts register",
    description: "Supplier payments and client receipts, with allocated and unallocated (advance) amounts.",
    permission: "payments.view",
    dated: true,
    columns: [
      { key: "number", label: "Number", type: "text" }, { key: "date", label: "Date", type: "date" }, { key: "direction", label: "Type", type: "text" }, { key: "party", label: "Party", type: "text" }, { key: "project", label: "Project", type: "text" }, { key: "mode", label: "Mode", type: "text" },
      { key: "reference", label: "Reference", type: "text" }, { key: "amount", label: "Amount", type: "money" }, { key: "tds", label: "TDS", type: "money" }, { key: "allocated", label: "Allocated", type: "money" }, { key: "advance", label: "Unallocated", type: "money" }, { key: "status", label: "Status", type: "text" },
    ],
  },
  {
    key: "receivables",
    title: "Receivables ageing",
    description: "Certified running bills not yet fully paid by the client (client payments settle running bills, oldest first), by age since the bill date.",
    permission: "rabill.view",
    dated: false,
    columns: [
      { key: "number", label: "Running bill", type: "text" }, { key: "date", label: "Bill date", type: "date" }, { key: "project", label: "Project", type: "text" }, { key: "client", label: "Client", type: "text" },
      { key: "netReceivable", label: "Net payable", type: "money" }, { key: "received", label: "Paid", type: "money" }, { key: "outstanding", label: "Outstanding", type: "money" }, { key: "overdueDays", label: "Days since bill", type: "int" }, { key: "ageing", label: "Ageing", type: "text" },
    ],
  },
  {
    key: "stock-by-location",
    title: "Stock by location",
    description: "On-hand, reserved and available quantity for every item–brand at every location.",
    permission: "items.view",
    dated: false,
    columns: [
      { key: "location", label: "Location", type: "text" }, { key: "project", label: "Project", type: "text" }, { key: "item", label: "Item", type: "text" }, { key: "brand", label: "Brand", type: "text" }, { key: "unit", label: "Unit", type: "text" },
      { key: "onHand", label: "On hand", type: "qty" }, { key: "reserved", label: "Reserved", type: "qty" }, { key: "available", label: "Available", type: "qty" },
    ],
  },
  {
    key: "mrp-shortages",
    title: "Material shortages",
    description: "Open project requirements not yet covered by site stock, open orders, open requisitions or consumption.",
    permission: "mrp.view",
    dated: false,
    columns: [
      { key: "project", label: "Project", type: "text" }, { key: "item", label: "Item", type: "text" }, { key: "brand", label: "Brand", type: "text" }, { key: "unit", label: "Unit", type: "text" }, { key: "required", label: "Required", type: "qty" },
      { key: "covered", label: "Covered", type: "qty" }, { key: "shortage", label: "Shortage", type: "qty" }, { key: "requiredBy", label: "Required by", type: "date" },
    ],
  },
];

export function reportByKey(key: string) {
  return REPORTS.find((r) => r.key === key) ?? null;
}

export function availableReports(actor: Actor) {
  if (!can(actor, "reports.commercial")) return [];
  return REPORTS.filter((r) => can(actor, r.permission));
}

export async function runReport(actor: Actor, key: string, raw: unknown) {
  const def = reportByKey(key);
  if (!def) throw new NotFoundError("Report");
  if (!can(actor, "reports.commercial") || !can(actor, def.permission)) throw new ForbiddenError("You do not have access to this report.");
  const filters = reportFilters.parse(raw ?? {});
  const rows = await FS_REPORTS[def.key]!(actor, filters);
  return { def: { key: def.key, title: def.title, description: def.description, columns: def.columns, dated: def.dated }, filters, rows };
}

/** RFC 4180 CSV; cells that could be read as spreadsheet formulas are prefixed with an apostrophe. */
export function toCsv(columns: Column[], rows: ReportRow[]): string {
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.map((c) => cell(c.label)).join(","), ...rows.map((r) => columns.map((c) => cell(r[c.key])).join(","))].join("\r\n");
}
