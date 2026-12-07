// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of service.
import { type Actor } from "@/lib/permissions/definitions";

export interface Api {
  getOrganization(organizationId: string): Promise<{
    id: string;
    name: string;
    createdAt: Date;
    updatedAt: Date;
    legalName: string | null;
    address: string | null;
    phone: string | null;
    email: string | null;
    logoDataUrl: string | null;
}>;
  updateCompany(actor: Actor, input: unknown): Promise<{
    id: string;
    name: string;
    createdAt: Date;
    updatedAt: Date;
    legalName: string | null;
    address: string | null;
    phone: string | null;
    email: string | null;
    logoDataUrl: string | null;
}>;
  getRoleMatrix(organizationId?: string): Promise<{
    permissions: {
        key: "dashboard.view" | "projects.view_all" | "projects.create" | "projects.edit" | "projects.archive" | "projects.post_status" | "departments.manage" | "members.view" | "members.manage" | "users.manage_admins" | "tasks.view_all" | "tasks.create" | "tasks.manage" | "tasks.update_assigned" | "tasks.comment" | "reports.view" | "reports.own" | "reports.commercial" | "items.view" | "items.manage" | "locations.manage" | "stock.post" | "stock.adjust" | "stock.reserve" | "stock.transfer" | "stock.consume" | "parties.view" | "parties.manage" | "mrp.view" | "mrp.manage" | "pr.view" | "pr.create" | "pr.approve" | "rfq.view" | "rfq.manage" | "rfq.approve" | "po.view" | "po.create" | "po.approve" | "po.cancel" | "grn.view" | "grn.create" | "grn.post" | "grn.reverse" | "bills.view" | "bills.manage" | "bills.approve" | "bills.override_match" | "payments.view" | "payments.manage" | "accounts.view" | "cpo.view" | "cpo.manage" | "cpo.approve" | "so.view" | "so.manage" | "so.approve" | "rabill.view" | "rabill.manage" | "rabill.approve" | "rabill.certify" | "invoice.view" | "invoice.manage" | "invoice.approve" | "attachments.verify" | "approvals.view" | "settings.commercial" | "settings.company" | "settings.roles" | "audit.view";
        name: "View dashboard" | "View all projects" | "Create projects" | "Edit projects" | "Archive projects" | "Post project status" | "Manage departments" | "View team directory" | "Manage team members" | "Manage administrators" | "View all tasks" | "Create tasks" | "Manage tasks" | "Update assigned tasks" | "Comment on tasks" | "Task reports" | "Own task report" | "Commercial reports & exports" | "View inventory" | "Manage items & brands" | "Manage stock locations" | "Post stock inward / outward" | "Manual stock changes" | "Reserve stock" | "Transfers & challans" | "Record site consumption" | "View clients & suppliers" | "Manage clients & suppliers" | "View material planning" | "Manage material requirements" | "View purchase requisitions" | "Raise purchase requisitions" | "Approve purchase requisitions" | "View rate enquiries" | "Manage rate enquiries" | "Approve RFQ awards" | "View purchase orders" | "Create purchase orders" | "Approve purchase orders" | "Cancel / close purchase orders" | "View site receipts" | "Capture site receipts" | "Verify & post GRNs" | "Reverse posted GRNs" | "View supplier bills" | "Enter supplier bills" | "Approve supplier bills" | "Override match exceptions" | "View payments & receipts" | "Record payments & receipts" | "Project accounts" | "View client POs" | "Manage client POs" | "Approve client POs" | "View sales orders" | "Manage sales orders" | "Approve sales orders" | "View running bills" | "Prepare running bills" | "Review & submit running bills" | "Record client certification" | "View client invoices" | "Record invoices" | "Reconcile client invoices" | "Verify evidence" | "Approvals inbox" | "Commercial settings" | "Company settings" | "Roles & permissions" | "Audit log";
        group: "Dashboard" | "Projects" | "Departments" | "Team Members" | "Tasks" | "Reports" | "Inventory" | "Parties" | "Material Planning" | "Procurement" | "Stores & Site" | "Sales & Contracts" | "Billing" | "Accounts" | "Documents" | "Administration";
        description: "Open the dashboard." | "See every project (and its commercial records), not only projects the user manages, created, belongs to or has tasks in." | "Create new projects / sites." | "Edit details and members of accessible projects." | "Archive and restore accessible projects." | "Write current-status updates on accessible projects." | "Create, edit and deactivate departments and their memberships." | "See the full team member directory and profiles." | "Create and edit non-administrator accounts, activate/deactivate them and issue password-reset links." | "Create administrators and change any account's role." | "See every task in the organization." | "Create and assign tasks on accessible projects." | "Edit, reassign and cancel tasks on accessible projects." | "Update status and progress of tasks assigned to the user." | "Add comments to visible tasks." | "Print / export / share project, department, member and global task lists within the user's access." | "Print / export the user's own task list." | "Run and export procurement, stock, billing and accounts reports (rows still limited to accessible projects)." | "See items, brands, locations, stock balances and the stock ledger." | "Create, edit and deactivate items and brands, link brands, set HSN/GST and reorder levels." | "Create and edit warehouses and site stores." | "Record manual stock received (inward) and issued (outward)." | "Owner only: manual inward / outward, adjustments and reversals of manual entries — each needs a reason and an evidence file. Normal stock moves through receipts, challans and consumption." | "Reserve and release stock for projects." | "Create, dispatch and cancel delivery challans / stock transfers and returns." | "Record material consumed / installed at a project site." | "See the client and supplier directory." | "Create and edit clients and suppliers, GST and bank details." | "See project material requirements, availability and shortages." | "Add and edit project material requirements." | "See purchase requisitions." | "Create, edit and submit purchase requisitions." | "Finalize requisitions (the creator can also finalize them; no separate approval)." | "See rate enquiries, supplier quotations and comparisons." | "Create RFQs, record supplier quotations and propose awards." | "Confirm supplier awards (rate-enquiry users award directly; no separate approval)." | "See purchase orders." | "Create, edit, submit, send and amend purchase orders." | "Finalize purchase orders (anyone who creates POs finalizes them in one step). Also amends a finalized PO." | "Cancel purchase orders, including cancelling or short-closing a finalized PO." | "See GRNs / site material receipts and challans." | "Record received quantities, photos and signed challans and submit them for verification." | "Confirm receipts to stock (the receiver also confirms them once proof is uploaded)." | "Reverse a confirmed receipt (creates reversal stock entries)." | "See supplier invoices and their matching status." | "Enter, edit and submit supplier bills and supplier credit/debit notes." | "Finalize supplier bills (bills that match the PO / receipts are finalized by accounts in one step). Also cancels a final bill and applies supplier credit / debit notes." | "Approve a bill despite PO/GRN match exceptions (reason mandatory)." | "See supplier payments and client receipts." | "Record supplier payments / client receipts, allocate and reverse them." | "See project financial summaries, ledgers and aging." | "See client purchase orders / contracts." | "Create, edit, submit and amend client purchase orders." | "Finalize client POs, and amend / vary / close / cancel an active client PO." | "See sales orders." | "Create, edit, submit and amend sales orders." | "Confirm sales orders (sales users confirm in one step). Amend / cancel / close of a confirmed order: Super Admin only." | "See RA bills, measurements and certifications." | "Prepare running bills and submit them to the client." | "Submit running bills to the client (preparers submit directly; no internal review)." | "Record client-certified quantities, deductions and disputes." | "See recorded invoice records and legacy WATCON invoices." | "Record invoices made in your accounting software (number, amounts, original PDF) against sales orders and running bills; draft client credit notes. WATCON never generates invoices." | "Record an invoice that differs from WATCON's amounts (with a reconciliation note), verify legacy invoices against the original invoice, cancel legacy invoices and apply client credit / debit notes. Cancelling a recorded invoice is Super Admin only." | "Mark attached proofs (photos, signed challans, invoices) verified or rejected." | "See the cross-module approvals inbox (only items the user may act on)." | "Company GST identity, numbering series, matching tolerances, approval limits and locations." | "Edit company name, logo and contact details." | "Change which permissions each role has." | "View the organization audit log.";
        superAdminOnly: boolean;
    }[];
    roles: {
        key: import("@/lib/enums").RoleKey;
        name: string;
        granted: string[];
    }[];
}>;
  updateRolePermissions(actor: Actor, input: unknown): Promise<void>;
  listAuditLogs(actor: Actor, opts: {
    page?: number;
    pageSize?: number;
    q?: string;
    entityType?: string;
}): Promise<{
    rows: ({
        actor: {
            employeeCode: string;
            fullName: string;
        } | null;
    } & {
        id: string;
        organizationId: string;
        createdAt: Date;
        projectId: string | null;
        metadata: import("@/lib/json").JsonValue | null;
        action: string;
        entityType: string;
        entityId: string | null;
        summary: string | null;
        ipAddress: string | null;
        actorId: string | null;
    })[];
    total: number;
    page: number;
    pageSize: number;
}>;
}
