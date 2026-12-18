// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of quotation.
// Runtime constants that lived in the old file (must exist in quotation.shared.ts): quotationSchema
import { z } from "zod";
import { type Actor } from "@/lib/permissions/definitions";
import { type MilestoneInput } from "@/modules/commercial/payment-terms";
import type { EntityAccess } from "@/modules/documents/access";
declare function loadScoped(actor: Actor, id: string): Promise<{
    lines: {
        id: string;
        description: string;
        brand: string | null;
        taxable: import("decimal.js").Decimal;
        total: import("decimal.js").Decimal;
        rate: import("decimal.js").Decimal;
        unit: string;
        gstRate: import("decimal.js").Decimal;
        quantity: import("decimal.js").Decimal;
        itemBrandId: string | null;
        /** Brands allowed on the line (item–brand ids of one item). */
        allowedItemBrandIds: string[];
        lineNo: number;
        hsnSac: string | null;
        discountPct: import("decimal.js").Decimal;
        taxAmount: import("decimal.js").Decimal;
        quotationId: string;
    }[];
    milestones: {
        id: string;
        organizationId: string;
        dueDate: Date | null;
        soId: string | null;
        label: string;
        amount: import("decimal.js").Decimal;
        note: string | null;
        basis: string;
        trigger: string;
        days: number | null;
        quotationId: string | null;
        sortOrder: number;
        percent: import("decimal.js").Decimal | null;
        achievedAt: Date | null;
        achievedById: string | null;
    }[];
} & {
    number: string;
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    taxable: import("decimal.js").Decimal;
    total: import("decimal.js").Decimal;
    createdById: string;
    status: import("@/lib/enums").ClientQuotationStatus;
    projectId: string;
    subject: string | null;
    version: number;
    taxAmount: import("decimal.js").Decimal;
    partyId: string;
    taxMode: import("@/lib/enums").TaxMode;
    revision: number;
    statusNote: string | null;
    notes: string | null;
    submittedById: string | null;
    submittedAt: Date | null;
    approvedById: string | null;
    approvedAt: Date | null;
    terms: string | null;
    roundOff: import("decimal.js").Decimal;
    placeOfSupply: string | null;
    sentAt: Date | null;
    quoteDate: Date;
    validUntil: Date | null;
    sentVia: string | null;
    accessToken: string;
    viewedAt: Date | null;
    rejectedAt: Date | null;
    deliveryTerms: string | null;
    paymentTermsText: string | null;
    otpHash: string | null;
    otpExpiresAt: Date | null;
    otpAttempts: number;
    acceptedAt: Date | null;
    acceptanceMethod: string | null;
    acceptedByName: string | null;
    acceptedByEmail: string | null;
    acceptedByRole: string | null;
    acceptedIp: string | null;
    acceptedAgent: string | null;
    acceptanceNote: string | null;
    acceptedRevision: number | null;
    acceptedSnapshot: import("@/lib/json").JsonValue | null;
    rejectionReason: string | null;
    convertedSoId: string | null;
    convertedAt: Date | null;
}>;
declare function snapshotOf(q: Awaited<ReturnType<typeof loadScoped>>): {
    number: string;
    revision: number;
    quoteDate: string;
    validUntil: string | null;
    taxMode: import("@/lib/enums").TaxMode;
    taxable: string;
    taxAmount: string;
    roundOff: string;
    total: string;
    deliveryTerms: string | null;
    paymentTermsText: string | null;
    terms: string | null;
    lines: {
        lineNo: number;
        itemBrandId: string | null;
        /** Brands allowed on the line (item–brand ids of one item). */
        allowedItemBrandIds: string[];
        description: string;
        brand: string | null;
        hsnSac: string | null;
        unit: string;
        quantity: string;
        rate: string;
        discountPct: string;
        gstRate: string;
        taxable: string;
        taxAmount: string;
        total: string;
    }[];
    milestones: {
        label: string;
        basis: string;
        percent: string | null;
        amount: string;
        trigger: string;
        dueDate: string | null;
        days: number | null;
        note: string | null;
    }[];
};
export type QuotationSnapshot = ReturnType<typeof snapshotOf>;
export type QuotationAction = "submit" | "approve" | "reject_approval" | "mark_sent" | "revise" | "cancel" | "client_rejected";
export type DisplayStatus = "DRAFT" | "PENDING_APPROVAL" | "APPROVED" | "SENT" | "VIEWED" | "ACCEPTED" | "REJECTED" | "EXPIRED" | "CONVERTED" | "CANCELLED";

export interface Api {
  createQuotation(actor: Actor, input: unknown): Promise<{
    number: string;
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    taxable: import("decimal.js").Decimal;
    total: import("decimal.js").Decimal;
    createdById: string;
    status: import("@/lib/enums").ClientQuotationStatus;
    projectId: string;
    subject: string | null;
    version: number;
    taxAmount: import("decimal.js").Decimal;
    partyId: string;
    taxMode: import("@/lib/enums").TaxMode;
    revision: number;
    statusNote: string | null;
    notes: string | null;
    submittedById: string | null;
    submittedAt: Date | null;
    approvedById: string | null;
    approvedAt: Date | null;
    terms: string | null;
    roundOff: import("decimal.js").Decimal;
    placeOfSupply: string | null;
    sentAt: Date | null;
    quoteDate: Date;
    validUntil: Date | null;
    sentVia: string | null;
    accessToken: string;
    viewedAt: Date | null;
    rejectedAt: Date | null;
    deliveryTerms: string | null;
    paymentTermsText: string | null;
    otpHash: string | null;
    otpExpiresAt: Date | null;
    otpAttempts: number;
    acceptedAt: Date | null;
    acceptanceMethod: string | null;
    acceptedByName: string | null;
    acceptedByEmail: string | null;
    acceptedByRole: string | null;
    acceptedIp: string | null;
    acceptedAgent: string | null;
    acceptanceNote: string | null;
    acceptedRevision: number | null;
    acceptedSnapshot: import("@/lib/json").JsonValue | null;
    rejectionReason: string | null;
    convertedSoId: string | null;
    convertedAt: Date | null;
}>;
  updateQuotation(actor: Actor, id: string, version: number, input: unknown): Promise<void>;
  duplicateQuotation(actor: Actor, id: string): Promise<{
    number: string;
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    taxable: import("decimal.js").Decimal;
    total: import("decimal.js").Decimal;
    createdById: string;
    status: import("@/lib/enums").ClientQuotationStatus;
    projectId: string;
    subject: string | null;
    version: number;
    taxAmount: import("decimal.js").Decimal;
    partyId: string;
    taxMode: import("@/lib/enums").TaxMode;
    revision: number;
    statusNote: string | null;
    notes: string | null;
    submittedById: string | null;
    submittedAt: Date | null;
    approvedById: string | null;
    approvedAt: Date | null;
    terms: string | null;
    roundOff: import("decimal.js").Decimal;
    placeOfSupply: string | null;
    sentAt: Date | null;
    quoteDate: Date;
    validUntil: Date | null;
    sentVia: string | null;
    accessToken: string;
    viewedAt: Date | null;
    rejectedAt: Date | null;
    deliveryTerms: string | null;
    paymentTermsText: string | null;
    otpHash: string | null;
    otpExpiresAt: Date | null;
    otpAttempts: number;
    acceptedAt: Date | null;
    acceptanceMethod: string | null;
    acceptedByName: string | null;
    acceptedByEmail: string | null;
    acceptedByRole: string | null;
    acceptedIp: string | null;
    acceptedAgent: string | null;
    acceptanceNote: string | null;
    acceptedRevision: number | null;
    acceptedSnapshot: import("@/lib/json").JsonValue | null;
    rejectionReason: string | null;
    convertedSoId: string | null;
    convertedAt: Date | null;
}>;
  quotationAction(actor: Actor, id: string, action: QuotationAction, opts: {
    version: number;
    note?: string | null;
    via?: string | null;
}): Promise<void>;
  recordAcceptance(actor: Actor, id: string, version: number, input: unknown): Promise<void>;
  convertToSalesOrder(actor: Actor, id: string): Promise<{
    soId: string;
    created: boolean;
}>;
  emailQuotation(actor: Actor, id: string, input: unknown): Promise<{
    delivered: boolean;
    reason?: string;
}>;
  getPublicQuotation(token: string): Promise<{
    q: {
        organization: {
            name: string;
            legalName: string | null;
            address: string | null;
            phone: string | null;
            email: string | null;
        };
        project: {
            id: string;
            name: string;
            code: string;
            siteAddress: string;
        };
        party: {
            id: string;
            name: string;
            code: string;
            legalName: string | null;
            address: string | null;
            phone: string | null;
            email: string | null;
            whatsappNumber: string | null;
            gstin: string | null;
            stateCode: string | null;
            city: string | null;
            pincode: string | null;
            contactPerson: string | null;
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
        lines: ({
            itemBrand: {
                id: string;
                item: {
                    name: string;
                    code: string;
                };
                brand: {
                    name: string;
                };
            } | null;
        } & {
            id: string;
            description: string;
            brand: string | null;
            taxable: import("decimal.js").Decimal;
            total: import("decimal.js").Decimal;
            rate: import("decimal.js").Decimal;
            unit: string;
            gstRate: import("decimal.js").Decimal;
            quantity: import("decimal.js").Decimal;
            itemBrandId: string | null;
        /** Brands allowed on the line (item–brand ids of one item). */
        allowedItemBrandIds: string[];
            lineNo: number;
            hsnSac: string | null;
            discountPct: import("decimal.js").Decimal;
            taxAmount: import("decimal.js").Decimal;
            quotationId: string;
        })[];
        milestones: {
            id: string;
            organizationId: string;
            dueDate: Date | null;
            soId: string | null;
            label: string;
            amount: import("decimal.js").Decimal;
            note: string | null;
            basis: string;
            trigger: string;
            days: number | null;
            quotationId: string | null;
            sortOrder: number;
            percent: import("decimal.js").Decimal | null;
            achievedAt: Date | null;
            achievedById: string | null;
        }[];
        convertedSo: {
            number: string;
            id: string;
            status: import("@/lib/enums").SoStatus;
        } | null;
    } & {
        number: string;
        id: string;
        organizationId: string;
        createdAt: Date;
        updatedAt: Date;
        taxable: import("decimal.js").Decimal;
        total: import("decimal.js").Decimal;
        createdById: string;
        status: import("@/lib/enums").ClientQuotationStatus;
        projectId: string;
        subject: string | null;
        version: number;
        taxAmount: import("decimal.js").Decimal;
        partyId: string;
        taxMode: import("@/lib/enums").TaxMode;
        revision: number;
        statusNote: string | null;
        notes: string | null;
        submittedById: string | null;
        submittedAt: Date | null;
        approvedById: string | null;
        approvedAt: Date | null;
        terms: string | null;
        roundOff: import("decimal.js").Decimal;
        placeOfSupply: string | null;
        sentAt: Date | null;
        quoteDate: Date;
        validUntil: Date | null;
        sentVia: string | null;
        accessToken: string;
        viewedAt: Date | null;
        rejectedAt: Date | null;
        deliveryTerms: string | null;
        paymentTermsText: string | null;
        otpHash: string | null;
        otpExpiresAt: Date | null;
        otpAttempts: number;
        acceptedAt: Date | null;
        acceptanceMethod: string | null;
        acceptedByName: string | null;
        acceptedByEmail: string | null;
        acceptedByRole: string | null;
        acceptedIp: string | null;
        acceptedAgent: string | null;
        acceptanceNote: string | null;
        acceptedRevision: number | null;
        acceptedSnapshot: import("@/lib/json").JsonValue | null;
        rejectionReason: string | null;
        convertedSoId: string | null;
        convertedAt: Date | null;
    };
    expired: boolean;
    canRespond: boolean;
    emailOnFile: string | null;
} | null>;
  requestAcceptanceCode(token: string): Promise<{
    sentTo: string;
}>;
  acceptViaLink(token: string, input: unknown, meta: {
    ip: string | null;
    userAgent: string | null;
}): Promise<{
    accepted: boolean;
}>;
  rejectViaLink(token: string, input: unknown, meta: {
    ip: string | null;
}): Promise<void>;
  getQuotation(actor: Actor, id: string): Promise<{
    q: {
        taxable: string;
        taxAmount: string;
        roundOff: string;
        total: string;
        lines: {
            quantity: string;
            rate: string;
            discountPct: string;
            gstRate: string;
            taxable: string;
            taxAmount: string;
            total: string;
            itemBrand: {
                id: string;
                item: {
                    name: string;
                    code: string;
                };
                brand: {
                    name: string;
                };
            } | null;
            id: string;
            description: string;
            brand: string | null;
            unit: string;
            itemBrandId: string | null;
        /** Brands allowed on the line (item–brand ids of one item). */
        allowedItemBrandIds: string[];
            lineNo: number;
            hsnSac: string | null;
            quotationId: string;
        }[];
        milestones: {
            percent: string | null;
            amount: string;
            dueDate: string | null;
            id: string;
            organizationId: string;
            soId: string | null;
            label: string;
            note: string | null;
            basis: string;
            trigger: string;
            days: number | null;
            quotationId: string | null;
            sortOrder: number;
            achievedAt: Date | null;
            achievedById: string | null;
        }[];
        project: {
            id: string;
            name: string;
            code: string;
            siteAddress: string;
        };
        party: {
            id: string;
            name: string;
            code: string;
            legalName: string | null;
            address: string | null;
            phone: string | null;
            email: string | null;
            whatsappNumber: string | null;
            gstin: string | null;
            stateCode: string | null;
            city: string | null;
            pincode: string | null;
            contactPerson: string | null;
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
        revisions: {
            id: string;
            createdAt: Date;
            createdById: string;
            reason: string | null;
            revision: number;
            snapshot: import("@/lib/json").JsonValue;
            quotationId: string;
        }[];
        convertedSo: {
            number: string;
            id: string;
            status: import("@/lib/enums").SoStatus;
        } | null;
        number: string;
        id: string;
        organizationId: string;
        createdAt: Date;
        updatedAt: Date;
        createdById: string;
        status: import("@/lib/enums").ClientQuotationStatus;
        projectId: string;
        subject: string | null;
        version: number;
        partyId: string;
        taxMode: import("@/lib/enums").TaxMode;
        revision: number;
        statusNote: string | null;
        notes: string | null;
        submittedById: string | null;
        submittedAt: Date | null;
        approvedById: string | null;
        approvedAt: Date | null;
        terms: string | null;
        placeOfSupply: string | null;
        sentAt: Date | null;
        quoteDate: Date;
        validUntil: Date | null;
        sentVia: string | null;
        accessToken: string;
        viewedAt: Date | null;
        rejectedAt: Date | null;
        deliveryTerms: string | null;
        paymentTermsText: string | null;
        otpHash: string | null;
        otpExpiresAt: Date | null;
        otpAttempts: number;
        acceptedAt: Date | null;
        acceptanceMethod: string | null;
        acceptedByName: string | null;
        acceptedByEmail: string | null;
        acceptedByRole: string | null;
        acceptedIp: string | null;
        acceptedAgent: string | null;
        acceptanceNote: string | null;
        acceptedRevision: number | null;
        acceptedSnapshot: import("@/lib/json").JsonValue | null;
        rejectionReason: string | null;
        convertedSoId: string | null;
        convertedAt: Date | null;
    };
    displayStatus: DisplayStatus;
    expired: boolean;
    link: string | null;
    can: {
        edit: boolean;
        submit: boolean;
        approve: boolean;
        approveBlockedReason: string | null;
        share: boolean;
        markSent: boolean;
        revise: boolean;
        recordAcceptance: boolean;
        recordRejection: boolean;
        convert: boolean;
        duplicate: boolean;
        cancel: boolean;
    };
}>;
  listQuotations(actor: Actor, raw: unknown): Promise<{
    rows: {
        id: string;
        number: string;
        revision: number;
        subject: string | null;
        party: string;
        project: {
            id: string;
            code: string;
        };
        quoteDate: string;
        validUntil: string | null;
        total: string;
        status: DisplayStatus;
    }[];
    total: number;
    page: number;
    pageSize: number;
    counts: Record<string, number>;
}>;
  loadQuotationScoped(actor: Actor, id: string): ReturnType<typeof loadScoped>;
  quotationAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
  listPaymentTemplates(actor: Actor): Promise<{
    id: string;
    name: string;
    milestones: MilestoneInput[];
}[]>;
  quotationByToken(token: string): Promise<{
    id: string;
    organizationId: string;
    status: string;
    createdById: string;
} | null>;
  savePaymentTemplate(actor: Actor, data: {
    name: string;
    milestones: MilestoneInput[];
}): Promise<{
    id: string;
    name: string;
}>;
}
