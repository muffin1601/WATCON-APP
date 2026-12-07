// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of po.
// Runtime constants that lived in the old file (must exist in po.shared.ts): poSchema, poInclude, poListQuerySchema
import type { z } from "zod";
import type { poSchema } from "./po.shared";
import { type Actor } from "@/lib/permissions/definitions";
import type { EntityAccess } from "@/modules/documents/access";
export type PoInput = z.input<typeof poSchema>;
export type PoAction = "finalize" | "submit" | "approve" | "reject" | "send" | "acknowledge" | "amend" | "cancel" | "close";

export interface Api {
  createPo(actor: Actor, input: unknown): Promise<{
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
    status: import("@/lib/enums").PoStatus;
    paymentMilestones: import("@/lib/json").JsonValue | null;
    projectId: string | null;
    version: number;
    partyId: string;
    orderDate: Date;
    deliveryAddress: string | null;
    paymentTerms: string | null;
    taxMode: import("@/lib/enums").TaxMode;
    revision: number;
    statusNote: string | null;
    submittedById: string | null;
    submittedAt: Date | null;
    approvedById: string | null;
    approvedAt: Date | null;
    deliveryLocationId: string;
    expectedDate: Date | null;
    advanceAmount: import("decimal.js").default;
    charges: import("decimal.js").default;
    chargesGstRate: import("decimal.js").default;
    rfqId: string | null;
    prId: string | null;
    advancePct: import("decimal.js").default | null;
    creditDays: number | null;
    warranty: string | null;
    terms: string | null;
    internalRemarks: string | null;
    purpose: import("@/lib/enums").PurchasePurpose;
    roundOff: import("decimal.js").default;
    placeOfSupply: string | null;
    discountTotal: import("decimal.js").default;
    sentAt: Date | null;
    acknowledgedAt: Date | null;
    acknowledgementRef: string | null;
    closedAt: Date | null;
}>;
  updatePo(actor: Actor, id: string, version: number, input: unknown): Promise<void>;
  poAction(actor: Actor, id: string, action: PoAction, opts: {
    version: number;
    note?: string | null;
    via?: string | null;
}): Promise<void | {
    approved: boolean;
}>;
  getPo(actor: Actor, id: string): Promise<{
    financial: {
        poValue: string;
        receivedValue: string;
        pendingValue: string;
        billed: string;
        paid: string;
        advance: string;
        outstanding: string;
        unbilledCommitment: string;
        remainingPayment: string;
        heldBills: number;
    } | null;
    po: {
        total: string;
        taxable: string;
        cgst: string;
        sgst: string;
        igst: string;
        charges: string;
        roundOff: string;
        discountTotal: string;
        advanceAmount: string;
        lines: {
            quantity: string;
            rate: string;
            discountPct: string;
            gstRate: string;
            taxable: string;
            taxAmount: string;
            total: string;
            receivedQty: string;
            acceptedQty: string;
            rejectedQty: string;
            returnedQty: string;
            billedQty: string;
            pendingQty: string;
            itemBrand: {
                id: string;
                item: {
                    id: string;
                    name: string;
                    code: string;
                    unit: string;
                    hsnCode: string | null;
                };
                brand: {
                    id: string;
                    name: string;
                };
            };
            requirement: {
                id: string;
                project: {
                    id: string;
                    code: string;
                } | null;
            } | null;
            id: string;
            description: string | null;
            itemId: string;
            unit: string;
            hsnCode: string | null;
            itemBrandId: string;
            lineNo: number;
            requirementId: string | null;
            prLineId: string | null;
            quotationLineId: string | null;
            poId: string;
        }[];
        bills: {
            total: string;
            paidAmount: string;
            number: string;
            id: string;
            status: import("@/lib/enums").BillStatus;
            supplierInvoiceNo: string;
            netPayable: import("decimal.js").default;
            adjustedAmount: import("decimal.js").default;
        }[];
        payments: {
            amount: string;
            unallocated: string;
            number: string;
            id: string;
            paymentDate: Date;
            allocatedAmount: import("decimal.js").default;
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
        rfq: {
            number: string;
            id: string;
        } | null;
        createdBy: {
            id: string;
            fullName: string;
        };
        grns: {
            number: string;
            id: string;
            status: import("@/lib/enums").GrnStatus;
            receiptDate: Date;
        }[];
        submittedBy: {
            id: string;
            fullName: string;
        } | null;
        approvedBy: {
            id: string;
            fullName: string;
        } | null;
        pr: {
            number: string;
            id: string;
        } | null;
        deliveryLocation: {
            type: import("@/lib/enums").LocationType;
            id: string;
            name: string;
            address: string | null;
        };
        revisions: ({
            createdBy: {
                fullName: string;
            };
        } & {
            id: string;
            createdAt: Date;
            createdById: string;
            reason: string;
            revision: number;
            poId: string;
            snapshot: import("@/lib/json").JsonValue;
        })[];
        number: string;
        id: string;
        organizationId: string;
        createdAt: Date;
        updatedAt: Date;
        createdById: string;
        status: import("@/lib/enums").PoStatus;
        paymentMilestones: import("@/lib/json").JsonValue | null;
        projectId: string | null;
        version: number;
        partyId: string;
        orderDate: Date;
        deliveryAddress: string | null;
        paymentTerms: string | null;
        taxMode: import("@/lib/enums").TaxMode;
        revision: number;
        statusNote: string | null;
        submittedById: string | null;
        submittedAt: Date | null;
        approvedById: string | null;
        approvedAt: Date | null;
        deliveryLocationId: string;
        expectedDate: Date | null;
        chargesGstRate: import("decimal.js").default;
        rfqId: string | null;
        prId: string | null;
        advancePct: import("decimal.js").default | null;
        creditDays: number | null;
        warranty: string | null;
        terms: string | null;
        internalRemarks: string | null;
        purpose: import("@/lib/enums").PurchasePurpose;
        placeOfSupply: string | null;
        sentAt: Date | null;
        acknowledgedAt: Date | null;
        acknowledgementRef: string | null;
        closedAt: Date | null;
    };
    paidToDate: string;
    /** Paid against this PO but not yet set against its bills (supplier advance). */
    advanceOnPo: string;
    can: {
        edit: boolean;
        submit: boolean;
        finalize: boolean;
        /** Finalize always makes the PO final in one step (simplified workflow). */
        finalizeApproves: boolean;
        approve: boolean;
        approveBlockedReason: string | null;
        send: boolean;
        acknowledge: boolean;
        amend: boolean;
        cancel: boolean;
        close: boolean;
        /** Finalized: users who cannot amend / cancel it themselves ask the Super Admin. */
        requestChange: boolean;
        receive: boolean;
        bill: boolean;
        pay: boolean;
    };
}>;
  listPos(actor: Actor, raw: unknown): Promise<{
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
        pending?: "1" | undefined;
        from?: string | undefined;
        to?: string | undefined;
    };
    rows: {
        total: string;
        project: {
            id: string;
            code: string;
        } | null;
        party: {
            id: string;
            name: string;
        };
        number: string;
        id: string;
        organizationId: string;
        createdAt: Date;
        updatedAt: Date;
        taxable: import("decimal.js").default;
        cgst: import("decimal.js").default;
        sgst: import("decimal.js").default;
        igst: import("decimal.js").default;
        createdById: string;
        status: import("@/lib/enums").PoStatus;
        paymentMilestones: import("@/lib/json").JsonValue | null;
        projectId: string | null;
        version: number;
        partyId: string;
        orderDate: Date;
        deliveryAddress: string | null;
        paymentTerms: string | null;
        taxMode: import("@/lib/enums").TaxMode;
        revision: number;
        statusNote: string | null;
        submittedById: string | null;
        submittedAt: Date | null;
        approvedById: string | null;
        approvedAt: Date | null;
        deliveryLocationId: string;
        expectedDate: Date | null;
        advanceAmount: import("decimal.js").default;
        charges: import("decimal.js").default;
        chargesGstRate: import("decimal.js").default;
        rfqId: string | null;
        prId: string | null;
        advancePct: import("decimal.js").default | null;
        creditDays: number | null;
        warranty: string | null;
        terms: string | null;
        internalRemarks: string | null;
        purpose: import("@/lib/enums").PurchasePurpose;
        roundOff: import("decimal.js").default;
        placeOfSupply: string | null;
        discountTotal: import("decimal.js").default;
        sentAt: Date | null;
        acknowledgedAt: Date | null;
        acknowledgementRef: string | null;
        closedAt: Date | null;
    }[];
    byStatus: Record<string, {
        count: number;
        total: string;
    }>;
    filteredValue: string;
}>;
  poAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
  prefillFromPr(actor: Actor, prId: string): Promise<{
    projectId: string | null;
    prId: string;
    deliveryLocationId: string | null;
    expectedDate: string;
    partyId: string | null;
    lines: {
        itemBrandId: string;
        quantity: string;
        rate: string;
        discountPct: string;
        gstRate: string;
        prLineId: string;
        description: string;
    }[];
}>;
}
