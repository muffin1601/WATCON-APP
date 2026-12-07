// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of commercial.
import { type Actor } from "@/lib/permissions/definitions";

export interface Api {
  getCommercialAdmin(actor: Actor): Promise<{
    settings: import("@/modules/commercial/core").CommercialSettings;
    series: {
        docType: "PR" | "RFQ" | "SQ" | "PO" | "GRN" | "DC" | "SB" | "PAY" | "RCPT" | "RFND" | "QT" | "PI" | "CPO" | "SO" | "RAB" | "INV" | "CN" | "DN" | "SC";
        label: "Purchase requisition" | "Rate enquiry" | "Supplier quotation" | "Purchase order" | "Goods receipt note" | "Delivery challan" | "Supplier bill" | "Supplier payment" | "Client receipt" | "Client refund" | "Client quotation" | "Proforma / advance request" | "Client purchase order" | "Sales order" | "Running account bill" | "Tax invoice" | "Credit note" | "Debit note" | "Stock count";
        prefix: string;
        width: number;
        includeFiscalYear: boolean;
    }[];
    limits: {
        roleKey: import("@/lib/enums").RoleKey;
        docType: string;
        maxAmount: string;
    }[];
    roles: {
        key: "ADMIN" | "USER" | "PROJECT_MANAGER" | "SITE_ENGINEER" | "PURCHASE" | "STOREKEEPER" | "ACCOUNTS" | "VIEWER";
        label: string;
    }[];
    approvalDocTypes: {
        key: "PR" | "RFQ" | "SQ" | "PO" | "GRN" | "DC" | "SB" | "PAY" | "RCPT" | "RFND" | "QT" | "PI" | "CPO" | "SO" | "RAB" | "INV" | "CN" | "DN" | "SC";
        label: "Purchase requisition" | "Rate enquiry" | "Supplier quotation" | "Purchase order" | "Goods receipt note" | "Delivery challan" | "Supplier bill" | "Supplier payment" | "Client receipt" | "Client refund" | "Client quotation" | "Proforma / advance request" | "Client purchase order" | "Sales order" | "Running account bill" | "Tax invoice" | "Credit note" | "Debit note" | "Stock count";
    }[];
}>;
  updateCommercialSettings(actor: Actor, input: unknown): Promise<void>;
  updateSeries(actor: Actor, input: unknown): Promise<void>;
  setApprovalLimit(actor: Actor, input: unknown): Promise<void>;
}
