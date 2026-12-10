// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of rfq.
// Runtime constants that lived in the old file (must exist in rfq.shared.ts): rfqSchema, quotationSchema, addSuppliersSchema, awardSchema, convertQuotationSchema, rfqListQuerySchema
import type Decimal from "decimal.js";
import type { JsonValue } from "@/lib/json";
import { type Actor } from "@/lib/permissions/definitions";
import type { EntityAccess } from "@/modules/documents/access";
export type RfqAction = "send" | "cancel" | "close" | "approve_award" | "reject_award";
export type ComparisonQuote = {
    terms: string | null;
    lineTerms: string | null;
    advancePct: string | null;
    creditDays: number | null;
    warranty: string | null;
    quotationId: string;
    quotationLineId: string;
    partyId: string;
    partyName: string;
    quotationNumber: string;
    revision: number;
    brand: string;
    itemBrandId: string;
    quantity: string;
    rate: string;
    discountPct: string;
    gstRate: string;
    taxable: string;
    tax: string;
    freightShare: string;
    landedTotal: string;
    landedUnit: string;
    leadTimeDays: number | null;
    validUntil: string | null;
    expired: boolean;
    awardedQty: string;
    lowestRate: boolean;
    lowestLanded: boolean;
    recommended: boolean;
    reliability: {
        onTimePct: number | null;
        rejectionPct: number | null;
        receipts: number;
    };
};

export interface Api {
  createRfq(actor: Actor, input: unknown): Promise<{
    number: string;
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    createdById: string;
    status: import("@/lib/enums").RfqStatus;
    projectId: string | null;
    version: number;
    title: string;
    deliveryAddress: string | null;
    paymentTerms: string | null;
    requiredBy: Date | null;
    deliveryLocationId: string | null;
    prId: string | null;
    responseDue: Date | null;
    freightTerms: string | null;
    taxTerms: string | null;
    validityDays: number | null;
    specifications: string | null;
    awardNote: string | null;
    awardProposedById: string | null;
    awardProposedAt: Date | null;
    awardApprovedById: string | null;
    awardApprovedAt: Date | null;
}>;
  addRfqSuppliers(actor: Actor, id: string, input: unknown): Promise<{
    added: number;
}>;
  prefillRfqFromPr(actor: Actor, prId: string): Promise<{
    projectId: string | null;
    prId: string;
    prNumber: string;
    title: string;
    deliveryLocationId: string | null;
    requiredBy: string;
    supplierIds: string[];
    lines: {
        itemId: string;
        itemBrandId: string;
        quantity: string;
        prLineId: string;
        acceptableBrands: string;
        specifications: string;
    }[];
}>;
  rfqAction(actor: Actor, id: string, action: RfqAction, opts: {
    version: number;
    note?: string | null;
    via?: string | null;
}): Promise<void>;
  recordQuotation(actor: Actor, input: unknown): Promise<{
    number: string;
    id: string;
    organizationId: string;
    createdAt: Date;
    createdById: string;
    status: import("@/lib/enums").QuotationStatus;
    paymentMilestones: import("@/lib/json").JsonValue | null;
    remarks: string | null;
    partyId: string;
    paymentTerms: string | null;
    taxMode: import("@/lib/enums").TaxMode;
    revision: number;
    rfqId: string | null;
    advancePct: import("decimal.js").default | null;
    creditDays: number | null;
    warranty: string | null;
    quoteDate: Date;
    validUntil: Date | null;
    freight: import("decimal.js").default;
    freightGstRate: import("decimal.js").default;
    supplierRef: string | null;
    deliveryDays: number | null;
    viaPortal: boolean;
    supersedesId: string | null;
}>;
  markRfqSupplierShared(actor: Actor, rfqId: string, partyId: string, via: string): Promise<void>;
  getRfq(actor: Actor, id: string): Promise<{
    rfq: {
        lines: {
            quantity: string;
            orderedQty: string;
            openQty: string;
            item: {
                id: string;
                name: string;
                code: string;
                unit: string;
            };
            itemBrand: {
                id: string;
                brand: {
                    name: string;
                };
            } | null;
            id: string;
            itemId: string;
            unit: string;
            itemBrandId: string | null;
            lineNo: number;
            requirementId: string | null;
            prLineId: string | null;
            rfqId: string;
            specifications: string | null;
            acceptableBrands: string | null;
        }[];
        quotations: {
            convertible: boolean;
            freight: string;
            freightGstRate: string;
            lines: {
                quantity: string;
                rate: string;
                discountPct: string;
                gstRate: string;
                awardedQty: string;
                itemBrand: {
                    brand: {
                        name: string;
                    };
                };
                id: string;
                itemId: string;
                itemBrandId: string;
                remarks: string | null;
                paymentTerms: string | null;
                rfqLineId: string | null;
                leadTimeDays: number | null;
                quotationId: string;
            }[];
            party: {
                id: string;
                name: string;
            };
            number: string;
            id: string;
            organizationId: string;
            createdAt: Date;
            createdById: string;
            status: import("@/lib/enums").QuotationStatus;
            paymentMilestones: import("@/lib/json").JsonValue | null;
            remarks: string | null;
            partyId: string;
            paymentTerms: string | null;
            taxMode: import("@/lib/enums").TaxMode;
            revision: number;
            rfqId: string | null;
            advancePct: import("decimal.js").default | null;
            creditDays: number | null;
            warranty: string | null;
            quoteDate: Date;
            validUntil: Date | null;
            supplierRef: string | null;
            deliveryDays: number | null;
            viaPortal: boolean;
            supersedesId: string | null;
        }[];
        purchaseOrders: {
            version: number;
            total: string;
            number: string;
            id: string;
            party: {
                name: string;
            };
            status: import("@/lib/enums").PoStatus;
        }[];
        project: {
            id: string;
            name: string;
            code: string;
        } | null;
        createdBy: {
            id: string;
            fullName: string;
        };
        pr: {
            number: string;
            id: string;
        } | null;
        deliveryLocation: {
            id: string;
            name: string;
        } | null;
        awardProposedBy: {
            id: string;
            fullName: string;
        } | null;
        awardApprovedBy: {
            id: string;
            fullName: string;
        } | null;
        suppliers: ({
            party: {
                id: string;
                name: string;
                phone: string | null;
                email: string | null;
                whatsappNumber: string | null;
            };
        } & {
            id: string;
            createdAt: Date;
            status: string;
            partyId: string;
            rfqId: string;
            sentAt: Date | null;
            sentVia: string | null;
            accessToken: string;
            viewedAt: Date | null;
        })[];
        number: string;
        id: string;
        organizationId: string;
        createdAt: Date;
        updatedAt: Date;
        createdById: string;
        status: import("@/lib/enums").RfqStatus;
        projectId: string | null;
        version: number;
        title: string;
        deliveryAddress: string | null;
        paymentTerms: string | null;
        requiredBy: Date | null;
        deliveryLocationId: string | null;
        prId: string | null;
        responseDue: Date | null;
        freightTerms: string | null;
        taxTerms: string | null;
        validityDays: number | null;
        specifications: string | null;
        awardNote: string | null;
        awardProposedById: string | null;
        awardProposedAt: Date | null;
        awardApprovedById: string | null;
        awardApprovedAt: Date | null;
    };
    comparison: {
        line: {
            quantity: string;
            item: {
                id: string;
                name: string;
                code: string;
                unit: string;
            };
            itemBrand: {
                id: string;
                brand: {
                    name: string;
                };
            } | null;
            id: string;
            itemId: string;
            unit: string;
            itemBrandId: string | null;
            lineNo: number;
            requirementId: string | null;
            prLineId: string | null;
            rfqId: string;
            specifications: string | null;
            acceptableBrands: string | null;
        };
        quotes: ComparisonQuote[];
        awarded: string;
    }[];
    can: {
        manage: boolean;
        send: boolean;
        award: boolean;
        approveAward: boolean;
        approveBlockedReason: string | null;
        createPos: boolean;
        cancel: boolean;
        close: boolean;
        convert: boolean;
    };
    poSuppliers: string[];
}>;
  proposeAward(actor: Actor, rfqId: string, input: unknown): Promise<void>;
  createPosFromAward(actor: Actor, rfqId: string): Promise<{
    id: string;
    number: string;
}[]>;
  convertQuotationToPo(actor: Actor, input: unknown): Promise<{
    id: string;
    number: string;
}>;
  listRfqs(actor: Actor, raw: unknown): Promise<{
    total: number;
    page: number;
    pageSize: number;
    query: {
        page: number;
        pageSize: number;
        q?: string | undefined;
        status?: string | undefined;
        projectId?: string | undefined;
    };
    rows: ({
        _count: {
            lines: number;
            quotations: number;
            suppliers: number;
        };
        project: {
            id: string;
            code: string;
        } | null;
    } & {
        number: string;
        id: string;
        organizationId: string;
        createdAt: Date;
        updatedAt: Date;
        createdById: string;
        status: import("@/lib/enums").RfqStatus;
        projectId: string | null;
        version: number;
        title: string;
        deliveryAddress: string | null;
        paymentTerms: string | null;
        requiredBy: Date | null;
        deliveryLocationId: string | null;
        prId: string | null;
        responseDue: Date | null;
        freightTerms: string | null;
        taxTerms: string | null;
        validityDays: number | null;
        specifications: string | null;
        awardNote: string | null;
        awardProposedById: string | null;
        awardProposedAt: Date | null;
        awardApprovedById: string | null;
        awardApprovedAt: Date | null;
    })[];
    byStatus: Record<string, number>;
}>;
  rfqAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
  quotationAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
}
