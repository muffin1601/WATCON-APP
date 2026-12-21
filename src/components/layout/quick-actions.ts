import { SHOW_TALLY_RECORDS, SHOW_TASKS } from "@/lib/features";
import type { PermissionKey } from "@/lib/permissions/definitions";

/**
 * Header "+ New" menu. Each action is shown only when the user holds its permission (checked in the dashboard
 * layout; every target page and server action re-checks). Inside a project the link carries `projectId`, so
 * the form opens with the project — and what follows from it — already filled in.
 */
export type QuickActionKey = "project" | "task" | "quotation" | "salesOrder" | "rfq" | "po" | "receipt" | "challan" | "raBill" | "tally" | "receiptIn" | "paymentOut" | "document";

type QuickAction = { key: QuickActionKey; label: string; group: "Work" | "Sales" | "Purchase & stores" | "Accounts"; perm: PermissionKey; href: (projectId: string | null) => string };

const withProject = (path: string, projectId: string | null, extra = "") => {
  const qs = [extra, projectId ? `projectId=${projectId}` : ""].filter(Boolean).join("&");
  return qs ? `${path}?${qs}` : path;
};

const ALL_QUICK_ACTIONS: QuickAction[] = [
  { key: "project", label: "Project", group: "Work", perm: "projects.create", href: () => "/projects/new" },
  { key: "task", label: "Task", group: "Work", perm: "tasks.create", href: (p) => withProject("/tasks/new", p) },
  { key: "document", label: "Upload document", group: "Work", perm: "projects.edit", href: (p) => (p ? `/projects/${p}?tab=documents` : "/documents") },
  { key: "quotation", label: "Quotation", group: "Sales", perm: "so.manage", href: (p) => withProject("/quotations/new", p) },
  { key: "salesOrder", label: "Sales order", group: "Sales", perm: "so.manage", href: (p) => withProject("/sales-orders/new", p) },
  { key: "raBill", label: "Running bill", group: "Sales", perm: "rabill.manage", href: (p) => withProject("/running-bills/new", p) },
  { key: "rfq", label: "Rate enquiry", group: "Purchase & stores", perm: "rfq.manage", href: (p) => (p ? `/projects/${p}?tab=planning` : "/rate-enquiries/new") },
  { key: "po", label: "Purchase order", group: "Purchase & stores", perm: "po.create", href: (p) => withProject("/purchase-orders/new", p) },
  { key: "receipt", label: "Material receipt", group: "Purchase & stores", perm: "grn.create", href: (p) => withProject("/site-receipts", p) },
  { key: "challan", label: "Site challan", group: "Purchase & stores", perm: "stock.transfer", href: (p) => (p ? `/projects/${p}/issue` : "/challans/new") },
  { key: "tally", label: "Tally invoice record", group: "Accounts", perm: "invoice.manage", href: (p) => withProject("/invoice-records/new", p) },
  { key: "receiptIn", label: "Client payment received", group: "Accounts", perm: "payments.manage", href: (p) => withProject("/payments/new", p, "direction=IN") },
  { key: "paymentOut", label: "Supplier payment", group: "Accounts", perm: "payments.manage", href: (p) => withProject("/payments/new", p, "direction=OUT") },
];

/** Tasks and Tally records are temporarily switched off (see `@/lib/features`). */
export const QUICK_ACTIONS = ALL_QUICK_ACTIONS.filter((a) => (SHOW_TASKS || a.key !== "task") && (SHOW_TALLY_RECORDS || a.key !== "tally"));
