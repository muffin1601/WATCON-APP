// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of payments.
// Runtime constants that lived in the old file (must exist in payments.shared.ts): PAYMENT_MODES, PAYMENT_MODE_LABELS, paymentSchema, refundSchema, paymentListQuerySchema
import type { z } from "zod";
import type { paymentSchema } from "./payments.shared";
import { type Actor } from "@/lib/permissions/definitions";
import type { EntityAccess } from "@/modules/documents/access";
export type PaymentInput = z.input<typeof paymentSchema>;
export type ProofFile = {
    fileName: string;
    bytes: Uint8Array;
};

export interface Api {
  createPayment(actor: Actor, input: unknown, proof?: ProofFile | null): Promise<{
    number: string;
    id: string;
    organizationId: string;
    createdAt: Date;
    createdById: string;
    status: import("@/lib/enums").PaymentStatus;
    projectId: string | null;
    version: number;
    direction: import("@/lib/enums").PaymentDirection;
    reference: string | null;
    remarks: string | null;
    idempotencyKey: string;
    soId: string | null;
    partyId: string;
    mode: import("@/lib/enums").PaymentMode;
    bankAccount: string | null;
    poId: string | null;
    tdsAmount: import("decimal.js").default;
    paymentDate: Date;
    amount: import("decimal.js").default;
    allocatedAmount: import("decimal.js").default;
    refundedAmount: import("decimal.js").default;
    refundOfId: string | null;
    cancelledById: string | null;
    cancelledAt: Date | null;
    cancelReason: string | null;
}>;
  allocatePayment(actor: Actor, paymentId: string, input: unknown): Promise<void>;
  reverseAllocation(actor: Actor, allocationId: string, reason: string | null | undefined): Promise<void>;
  cancelPayment(actor: Actor, id: string, version: number, reason: string | null | undefined): Promise<void>;
  refundClientAdvance(actor: Actor, receiptId: string, input: unknown): Promise<{
    number: string;
    id: string;
    organizationId: string;
    createdAt: Date;
    createdById: string;
    status: import("@/lib/enums").PaymentStatus;
    projectId: string | null;
    version: number;
    direction: import("@/lib/enums").PaymentDirection;
    reference: string | null;
    remarks: string | null;
    idempotencyKey: string;
    soId: string | null;
    partyId: string;
    mode: import("@/lib/enums").PaymentMode;
    bankAccount: string | null;
    poId: string | null;
    tdsAmount: import("decimal.js").default;
    paymentDate: Date;
    amount: import("decimal.js").default;
    allocatedAmount: import("decimal.js").default;
    refundedAmount: import("decimal.js").default;
    refundOfId: string | null;
    cancelledById: string | null;
    cancelledAt: Date | null;
    cancelReason: string | null;
}>;
  listPayments(actor: Actor, raw: unknown): Promise<{
    total: number;
    page: number;
    pageSize: number;
    query: {
        direction: "IN" | "OUT";
        page: number;
        pageSize: number;
        q?: string | undefined;
        projectId?: string | undefined;
        partyId?: string | undefined;
        advances?: "1" | undefined;
        status?: "CANCELLED" | "POSTED" | undefined;
    };
    rows: {
        id: string;
        number: string;
        direction: import("@/lib/enums").PaymentDirection;
        paymentDate: string;
        mode: import("@/lib/enums").PaymentMode;
        reference: string | null;
        amount: string;
        tdsAmount: string;
        gross: string;
        allocated: string;
        unallocated: string;
        isRefund: boolean;
        status: import("@/lib/enums").PaymentStatus;
        party: {
            id: string;
            name: string;
        };
        project: {
            id: string;
            code: string;
        } | null;
    }[];
    summary: {
        count: number;
        gross: string;
        advance: string;
        advanceCount: number;
    };
}>;
  getPayment(actor: Actor, id: string): Promise<{
    raApplications: {
        billId: string;
        number: string;
        amount: string;
    }[];
    payment: {
        amount: string;
        tdsAmount: string;
        allocatedAmount: string;
        refundedAmount: string;
        gross: string;
        allocations: {
            amount: string;
            supplierBill: {
                number: string;
                id: string;
                supplierInvoiceNo: string;
            } | null;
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
        refunds: {
            amount: string;
            number: string;
            id: string;
            status: import("@/lib/enums").PaymentStatus;
            paymentDate: Date;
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
            fullName: string;
        };
        po: {
            number: string;
            id: string;
        } | null;
        refundOf: {
            number: string;
            id: string;
        } | null;
        cancelledBy: {
            fullName: string;
        } | null;
        number: string;
        id: string;
        organizationId: string;
        createdAt: Date;
        createdById: string;
        status: import("@/lib/enums").PaymentStatus;
        projectId: string | null;
        version: number;
        direction: import("@/lib/enums").PaymentDirection;
        reference: string | null;
        remarks: string | null;
        idempotencyKey: string;
        soId: string | null;
        partyId: string;
        mode: import("@/lib/enums").PaymentMode;
        bankAccount: string | null;
        poId: string | null;
        paymentDate: Date;
        refundOfId: string | null;
        cancelledById: string | null;
        cancelledAt: Date | null;
        cancelReason: string | null;
    };
    unallocated: string;
    can: {
        allocate: boolean;
        refund: boolean;
        reverse: boolean;
        cancel: boolean;
        requestChange: boolean;
    };
}>;
  paymentAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
  outstandingRaBills(actor: Actor, partyId: string, projectId: string, soId?: string | null): Promise<{
    id: string;
    number: string;
    ref: string | null;
    date: string;
    dueDate: string | null;
    net: string;
    paid: string;
    outstanding: string;
    project: string | null;
}[]>;
  paymentDefaultsFor(actor: Actor, direction: "OUT" | "IN", documentId: string): Promise<{
    projectId: string | null;
    partyId: string;
} | null>;
  paymentSourceOf(actor: Actor, kind: "PO" | "SO", id: string): Promise<{
    id: string;
    number: string;
    partyId: string;
    projectId: string | null;
} | null>;
}
