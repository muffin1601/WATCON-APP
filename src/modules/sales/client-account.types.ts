// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of client-account.
// Runtime constants that lived in the old file (must exist in client-account.shared.ts): raValue
import { type Actor } from "@/lib/permissions/definitions";
export type ClientAccount = {
    scope: "PROJECT" | "SALES_ORDER";
    contractValue: string;
    received: string;
    outstandingBilled: string;
    unbilled: string;
    clientAdvances: string;
    unallocatedReceipts: string;
    paymentReceived: string;
    remainingContract: string;
    /** Material delivered (site receipts / client deliveries) at sales-order selling rates, excl. GST. */
    deliveredValue: string;
    /** Live running bills (certified amount once certified, else claimed), excl. GST. */
    runningBillValue: string;
    /** Material sent to site (dispatched challans + direct site deliveries + client deliveries) at SO rates incl. GST. */
    dispatchedValue: string;
    /** Material received at site (posted receipts) at SO rates incl. GST. */
    receivedAtSiteValue: string;
    /** Payment claims: live running bills submitted to the client, this-bill value only (never cumulative), incl. GST. */
    runningBillTotal: string;
    /**
     * Tally invoice records (Firestore backend; reference only — never money). All optional so the PostgreSQL
     * implementation, which has no invoice records, stays unchanged.
     */
    tallyInvoiceValue?: string;
    /** Tally invoice value not yet covered by money received (indicative; invoices are never "paid"). */
    outstandingInvoiceAmount?: string;
    /** Contract − Tally invoiced. */
    unbilledByInvoice?: string;
    /** Advance invoiced in Tally minus advance money actually received: an unpaid advance invoice is NOT money. */
    advanceInvoicedNotReceived?: string;
    nextMilestone: {
        soNumber: string;
        label: string;
        amount: string;
        dueNow: string;
        trigger: string;
        dueDate: string | null;
    } | null;
    clients: {
        id: string;
        name: string;
    }[];
};

export interface Api {
  clientAccount(actor: Actor, opts: {
    projectId: string;
    soId?: string | null;
}): Promise<ClientAccount>;
  soBillingLists(actor: Actor, soId: string): Promise<{
    raBills: {
        netPayable: string;
        number: string;
        id: string;
        status: import("@/lib/enums").RaBillStatus;
        raNumber: number;
    }[];
    receipts: {
        amount: string;
        number: string;
        id: string;
        status: import("@/lib/enums").PaymentStatus;
        paymentDate: Date;
    }[];
}>;
}
