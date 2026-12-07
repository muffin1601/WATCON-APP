// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of bills.
// Runtime constants that lived in the old file (must exist in bills.shared.ts): billSchema, exceptionsOf, billListQuerySchema
import type { z } from "zod";
import type { billSchema } from "./bills.shared";
import { type Actor } from "@/lib/permissions/definitions";
import type { EntityAccess } from "@/modules/documents/access";
import { type GrnLineRef, type MatchException, type PoLineRef } from "./match";
export type BillInput = z.input<typeof billSchema>;
type ExceptionsJson = {
    list: MatchException[];
    grnApplied?: Record<string, string>;
};
export type BillAction = "submit" | "approve" | "reject" | "cancel";

export interface Api {
  createBill(actor: Actor, input: unknown): Promise<{
    number: string;
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    taxable: import("decimal.js").default;
    cgst: import("decimal.js").default;
    sgst: import("decimal.js").default;
    igst: import("decimal.js").default;
    total: import("decimal.js").default;
    createdById: string;
    status: import("@/lib/enums").BillStatus;
    projectId: string | null;
    version: number;
    dueDate: Date | null;
    remarks: string | null;
    partyId: string;
    taxMode: import("@/lib/enums").TaxMode;
    statusNote: string | null;
    submittedById: string | null;
    submittedAt: Date | null;
    approvedById: string | null;
    approvedAt: Date | null;
    tdsRate: import("decimal.js").default | null;
    tdsSection: string | null;
    charges: import("decimal.js").default;
    chargesGstRate: import("decimal.js").default;
    poId: string | null;
    supplierInvoiceNo: string;
    invoiceKey: string;
    invoiceDate: Date;
    supplierGstin: string | null;
    roundOff: import("decimal.js").default;
    tdsAmount: import("decimal.js").default;
    netPayable: import("decimal.js").default;
    paidAmount: import("decimal.js").default;
    adjustedAmount: import("decimal.js").default;
    matchStatus: import("@/lib/enums").MatchStatus;
    exceptions: import("@/lib/json").JsonValue | null;
    overrideReason: string | null;
}>;
  updateBill(actor: Actor, id: string, version: number, input: unknown): Promise<void>;
  billAction(actor: Actor, id: string, action: BillAction, opts: {
    version: number;
    note?: string | null;
    override?: boolean;
}): Promise<void | {
    approved: boolean;
    exceptions: string[];
}>;
  getBill(actor: Actor, id: string): Promise<{
    bill: {
        taxable: string;
        cgst: string;
        sgst: string;
        igst: string;
        charges: string;
        roundOff: string;
        total: string;
        tdsRate: string | null;
        tdsAmount: string;
        netPayable: string;
        paidAmount: string;
        adjustedAmount: string;
        chargesGstRate: string;
        po: {
            total: string;
            number: string;
            id: string;
            status: import("@/lib/enums").PoStatus;
            taxMode: import("@/lib/enums").TaxMode;
        } | null;
        exceptionList: MatchException[];
        lines: {
            quantity: string;
            rate: string;
            discountPct: string;
            gstRate: string;
            taxable: string;
            taxAmount: string;
            total: string;
            poLine: {
                rate: string;
                quantity: string;
                acceptedQty: string;
                billedQty: string;
                id: string;
                unit: string;
                lineNo: number;
            } | null;
            grnLine: {
                acceptedQty: string;
                billedQty: string;
                id: string;
                grn: {
                    number: string;
                    id: string;
                };
            } | null;
            itemBrand: {
                item: {
                    name: string;
                    unit: string;
                };
                brand: {
                    name: string;
                };
            } | null;
            id: string;
            description: string;
            unit: string | null;
            hsnCode: string | null;
            itemBrandId: string | null;
            lineNo: number;
            poLineId: string | null;
            grnLineId: string | null;
            billId: string;
        }[];
        allocations: {
            amount: string;
            payment: {
                number: string;
                id: string;
                status: import("@/lib/enums").PaymentStatus;
                reference: string | null;
                mode: import("@/lib/enums").PaymentMode;
                paymentDate: Date;
            };
            reversedBy: {
                fullName: string;
            } | null;
            allocatedBy: {
                fullName: string;
            };
            id: string;
            organizationId: string;
            reversedById: string | null;
            reversedAt: Date | null;
            supplierBillId: string | null;
            clientInvoiceId: string | null;
            allocatedAt: Date;
            paymentId: string;
            allocatedById: string;
            reverseReason: string | null;
        }[];
        adjustmentNotes: {
            total: string;
            number: string;
            id: string;
            status: import("@/lib/enums").NoteStatus;
            reason: string;
            noteType: import("@/lib/enums").NoteType;
            noteDate: Date;
        }[];
        project: {
            id: string;
            name: string;
            code: string;
        } | null;
        party: {
            id: string;
            name: string;
            code: string;
            address: string | null;
            phone: string | null;
            email: string | null;
            whatsappNumber: string | null;
            gstin: string | null;
            stateCode: string | null;
            city: string | null;
        };
        createdBy: {
            id: string;
            fullName: string;
        };
        submittedBy: {
            id: string;
            fullName: string;
        } | null;
        approvedBy: {
            id: string;
            fullName: string;
        } | null;
        number: string;
        id: string;
        organizationId: string;
        createdAt: Date;
        updatedAt: Date;
        createdById: string;
        status: import("@/lib/enums").BillStatus;
        projectId: string | null;
        version: number;
        dueDate: Date | null;
        remarks: string | null;
        partyId: string;
        taxMode: import("@/lib/enums").TaxMode;
        statusNote: string | null;
        submittedById: string | null;
        submittedAt: Date | null;
        approvedById: string | null;
        approvedAt: Date | null;
        tdsSection: string | null;
        poId: string | null;
        supplierInvoiceNo: string;
        invoiceKey: string;
        invoiceDate: Date;
        supplierGstin: string | null;
        matchStatus: import("@/lib/enums").MatchStatus;
        exceptions: import("@/lib/json").JsonValue | null;
        overrideReason: string | null;
    };
    outstanding: string;
    overdue: boolean;
    can: {
        edit: boolean;
        submit: boolean;
        approve: boolean;
        override: boolean;
        approveBlockedReason: string | null;
        cancel: boolean;
        requestChange: boolean;
        pay: boolean;
        note: boolean;
    };
}>;
  listBills(actor: Actor, raw: unknown): Promise<{
    total: number;
    page: number;
    pageSize: number;
    query: {
        page: number;
        pageSize: number;
        q?: string | undefined;
        status?: string | undefined;
        projectId?: string | undefined;
        partyId?: string | undefined;
        view?: "exceptions" | "overdue" | "unpaid" | "approval" | undefined;
    };
    rows: {
        id: string;
        number: string;
        supplierInvoiceNo: string;
        invoiceDate: string;
        dueDate: string | null;
        status: import("@/lib/enums").BillStatus;
        matchStatus: import("@/lib/enums").MatchStatus;
        total: string;
        outstanding: string;
        overdue: boolean;
        party: {
            id: string;
            name: string;
        };
        project: {
            id: string;
            code: string;
        } | null;
        po: {
            number: string;
            id: string;
        } | null;
    }[];
    byStatus: Record<string, number>;
    exceptions: number;
    overdueCount: number;
    overdueValue: string;
    unpaidValue: string;
}>;
  billAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
  billablePoOptions(actor: Actor): Promise<{
    id: string;
    number: string;
    supplier: string;
    projectId: string | null;
    project: string | null;
    total: string;
    orderDate: string;
}[]>;
  billPrefillFromPo(actor: Actor, poId: string): Promise<{
    po: {
        id: string;
        number: string;
        taxMode: import("@/lib/enums").TaxMode;
        total: string;
    };
    project: {
        id: string;
        name: string;
        code: string;
    } | null;
    party: {
        tdsRate: string | null;
        id: string;
        name: string;
        gstin: string | null;
        stateCode: string | null;
        paymentTermsDays: number | null;
        tdsSection: string | null;
    };
    mode: "TWO_WAY" | "THREE_WAY";
    rateTolerancePct: string;
    companyState: string | null;
    lines: {
        poLineId: string;
        grnLineId: string | null;
        itemBrandId: string;
        description: string;
        hsnCode: string | null;
        unit: string;
        quantity: string;
        rate: string;
        discountPct: string;
        gstRate: string;
        note: string;
    }[];
    poLines: PoLineRef[];
    grnLines: GrnLineRef[];
    charges: string;
    chargesGstRate: string;
}>;
  outstandingBills(actor: Actor, partyId: string, projectId?: string | null, opts?: {
    generalStock?: boolean;
}): Promise<{
    id: string;
    number: string;
    ref: string;
    date: string;
    dueDate: string | null;
    net: string;
    outstanding: string;
    project: string | null;
}[]>;
  billVersion(organizationId: string, id: string): Promise<number>;
}
