// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of sales-order.
// Runtime constants that lived in the old file (must exist in sales-order.shared.ts): SO_LINE_KINDS, soSchema, soAmendmentSchema, soListQuerySchema
import { z } from "zod";
import { type Actor } from "@/lib/permissions/definitions";
import type { EntityAccess } from "@/modules/documents/access";
export type SoAction = "submit" | "approve" | "reject" | "close" | "cancel";
type Snapshot = {
    header: Record<string, unknown>;
    lines: Record<string, unknown>[];
};

export interface Api {
  createSalesOrder(actor: Actor, input: unknown): Promise<{
    number: string;
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    taxable: import("decimal.js").Decimal;
    total: import("decimal.js").Decimal;
    createdById: string;
    status: import("@/lib/enums").SoStatus;
    projectId: string;
    version: number;
    taxAmount: import("decimal.js").Decimal;
    partyId: string;
    clientPoId: string | null;
    orderDate: Date;
    deliveryDate: Date | null;
    deliveryAddress: string | null;
    billToAddressId: string | null;
    shipToAddressId: string | null;
    billTo: import("@/modules/parties/addresses").AddressSnapshot | null;
    shipTo: import("@/modules/parties/addresses").AddressSnapshot | null;
    deliverySchedule: string | null;
    billingSchedule: string | null;
    paymentTerms: string | null;
    extraDiscount: import("./sales-order.shared").ExtraDiscount | null;
    taxMode: import("@/lib/enums").TaxMode;
    placeOfSupply: string | null;
    billingMethod: "DELIVERY" | "TERMS";
    revision: number;
    statusNote: string | null;
    notes: string | null;
    submittedById: string | null;
    submittedAt: Date | null;
    approvedById: string | null;
    approvedAt: Date | null;
}>;
  updateSalesOrder(actor: Actor, id: string, version: number, input: unknown): Promise<void>;
  salesOrderAction(actor: Actor, id: string, action: SoAction, opts: {
    version: number;
    note?: string | null;
}): Promise<void>;
  requestSoAmendment(actor: Actor, soId: string, input: unknown): Promise<{
    id: string;
    organizationId: string;
    status: import("@/lib/enums").SoAmendmentStatus;
    projectId: string;
    reason: string;
    soId: string;
    requestNo: number;
    proposed: import("@/lib/json").JsonValue;
    beforeSnapshot: import("@/lib/json").JsonValue;
    requestedAt: Date;
    decidedAt: Date | null;
    decisionNote: string | null;
    appliedRevision: number | null;
    requestedById: string;
    decidedById: string | null;
}>;
  withdrawSoAmendment(actor: Actor, requestId: string): Promise<void>;
  decideSoAmendment(actor: Actor, requestId: string, decision: "approve" | "reject", note?: string | null): Promise<{
    applied: boolean;
    revision?: undefined;
} | {
    applied: boolean;
    revision: number;
}>;
  getSalesOrder(actor: Actor, id: string): Promise<{
    so: {
        taxable: string;
        taxAmount: string;
        total: string;
        lines: {
            quantity: string;
            rate: string;
            discountPct: string;
            /** The line's own discount; discountPct also includes the order's extra discount. */
            itemDiscountPct: string;
            gstRate: string;
            taxable: string;
            taxAmount: string;
            total: string;
            deliveredQty: string;
            returnedQty: string;
            invoicedQty: string;
            clientPoLine: {
                lineNo: number;
                quantity: string;
            } | null;
            itemBrand: {
                id: string;
                item: {
                    id: string;
                    name: string;
                    code: string;
                    unit: string;
                };
                brand: {
                    name: string;
                };
            } | null;
            id: string;
            description: string;
            kind: import("@/lib/enums").SoLineKind;
            unit: string;
            itemBrandId: string | null;
            soId: string;
            lineNo: number;
            clientPoLineId: string | null;
            hsnSac: string | null;
            /** INSTALLATION lines entered from a material line: how the charge was given. */
            installBasis: "PERCENT" | "PER_UNIT" | "ORDER_PERCENT" | null;
            part: string | null;
            installValue: string | null;
            /** Brands allowed on the line: any of them may be bought and sent to site. */
            allowedItemBrandIds: string[];
            /** Their brand names, in the same order (for "Make: A / B"). */
            allowedBrands: string[];
        }[];
        amendmentRequests: {
            proposed: {
                header: Record<string, string | null>;
                lines: Record<string, string | null>[];
            };
            beforeSnapshot: Snapshot;
            requestedBy: {
                id: string;
                fullName: string;
            };
            decidedBy: {
                fullName: string;
            } | null;
            id: string;
            organizationId: string;
            status: import("@/lib/enums").SoAmendmentStatus;
            projectId: string;
            reason: string;
            soId: string;
            requestNo: number;
            requestedAt: Date;
            decidedAt: Date | null;
            decisionNote: string | null;
            appliedRevision: number | null;
            requestedById: string;
            decidedById: string | null;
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
            address: string | null;
            phone: string | null;
            email: string | null;
            whatsappNumber: string | null;
            gstin: string | null;
            stateCode: string | null;
            city: string | null;
        };
        clientPo: {
            number: string;
            id: string;
            clientPoNumber: string;
        } | null;
        createdBy: {
            id: string;
            fullName: string;
        };
        challans: {
            number: string;
            id: string;
            status: import("@/lib/enums").ChallanStatus;
            dispatchDate: Date | null;
        }[];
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
        status: import("@/lib/enums").SoStatus;
        projectId: string;
        version: number;
        partyId: string;
        clientPoId: string | null;
        orderDate: Date;
        deliveryDate: Date | null;
        deliveryAddress: string | null;
        billToAddressId: string | null;
        shipToAddressId: string | null;
        billTo: import("@/modules/parties/addresses").AddressSnapshot | null;
        shipTo: import("@/modules/parties/addresses").AddressSnapshot | null;
        deliverySchedule: string | null;
        billingSchedule: string | null;
        paymentTerms: string | null;
        /** Extra discount on the order total (on top of line discounts), or null. */
        extraDiscount: import("./sales-order.shared").ExtraDiscount | null;
        taxMode: import("@/lib/enums").TaxMode;
        /** GST place of supply (state code): client PO, else bill-to state, else the client's state. */
        placeOfSupply: string | null;
        /** What running bills claim: delivered value, or payment-term instalments. */
        billingMethod: "DELIVERY" | "TERMS";
        revision: number;
        statusNote: string | null;
        notes: string | null;
        submittedById: string | null;
        submittedAt: Date | null;
        approvedById: string | null;
        approvedAt: Date | null;
    };
    fulfilment: {
        lineId: string;
        requisitioned: string;
        ordered: string;
        received: string;
        delivered: string;
        prs: {
            number: string;
            id: string;
            status: import("@/lib/enums").PrStatus;
        }[];
        pos: {
            number: string;
            id: string;
            status: import("@/lib/enums").PoStatus;
        }[];
        challans: {
            number: string;
            id: string;
            status: import("@/lib/enums").ChallanStatus;
        }[];
        invoices: {
            number: string;
            id: string;
            status: import("@/lib/enums").InvoiceStatus;
        }[];
    }[];
    pendingRequest: {
        id: string;
        requestNo: number;
        reason: string;
        requestedBy: string;
        requestedById: string;
        requestedAt: Date;
    } | null;
    can: {
        edit: boolean;
        submit: boolean;
        approve: boolean;
        approveBlockedReason: string | null;
        requestAmendment: boolean;
        decideAmendment: boolean;
        withdrawAmendment: boolean;
        close: boolean;
        cancel: boolean;
        deliver: boolean;
        planning: boolean;
    };
}>;
  listSalesOrders(actor: Actor, raw: unknown): Promise<{
    total: number;
    page: number;
    pageSize: number;
    pendingAmendments: number;
    rows: {
        id: string;
        number: string;
        revision: number;
        status: import("@/lib/enums").SoStatus;
        orderDate: string;
        deliveryDate: string | null;
        total: string;
        party: {
            id: string;
            name: string;
        };
        project: {
            id: string;
            code: string;
        };
        clientPo: string | null;
        fulfilledPct: number;
        pendingAmendment: boolean;
    }[];
    byStatus: Record<string, {
        count: number;
        total: string;
    }>;
}>;
  salesOrderPrefill(actor: Actor, opts: {
    projectId?: string | null;
    clientPoId?: string | null;
}): Promise<{
    projectId: string | null;
    partyId: string | null;
    clientPoId: string | null;
    deliveryAddress: string;
    lines: {
        clientPoLineId: string;
        description: string;
        /** Catalogue item and allowed brands from the contract line (empty when it is plain text). */
        allowedItemBrandIds: string[];
        hsnSac: string | null;
        unit: string;
        quantity: string;
        rate: string;
        discountPct: string;
        gstRate: string;
        note: string;
    }[];
}>;
  salesOrderOptions(actor: Actor, opts?: {
    projectId?: string;
    deliverable?: boolean;
}): Promise<{
    id: string;
    label: string;
    hint: string;
    projectId: string;
    partyId: string;
}[]>;
  salesOrderAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
  soAmendmentAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
  listPendingSoAmendments(actor: Actor): Promise<({
    project: {
        code: string;
    };
    so: {
        number: string;
        id: string;
        total: import("decimal.js").Decimal;
    };
    requestedBy: {
        fullName: string;
    };
} & {
    id: string;
    organizationId: string;
    status: import("@/lib/enums").SoAmendmentStatus;
    projectId: string;
    reason: string;
    soId: string;
    requestNo: number;
    proposed: import("@/lib/json").JsonValue;
    beforeSnapshot: import("@/lib/json").JsonValue;
    requestedAt: Date;
    decidedAt: Date | null;
    decisionNote: string | null;
    appliedRevision: number | null;
    requestedById: string;
    decidedById: string | null;
})[]>;
  salesOrderVersion(actor: Actor, id: string): Promise<number>;
  sourceQuotationOfSo(actor: Actor, soId: string): Promise<{
    id: string;
    number: string;
    status: string;
} | null>;
}
