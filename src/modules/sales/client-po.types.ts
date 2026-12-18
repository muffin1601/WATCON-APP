// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of client-po.
// Runtime constants that lived in the old file (must exist in client-po.shared.ts): cpoSchema, cpoInclude, listQuerySchema
import { z } from "zod";
import { type Actor } from "@/lib/permissions/definitions";
import type { EntityAccess } from "@/modules/documents/access";
export type CpoAction = "submit" | "approve" | "reject" | "amend" | "variation" | "close" | "cancel";

export interface Api {
  createClientPo(actor: Actor, input: unknown): Promise<{
    number: string;
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    taxable: import("decimal.js").Decimal;
    total: import("decimal.js").Decimal;
    createdById: string;
    startDate: Date | null;
    status: import("@/lib/enums").ContractStatus;
    projectId: string;
    scope: string | null;
    version: number;
    taxAmount: import("decimal.js").Decimal;
    partyId: string;
    paymentTerms: string | null;
    taxMode: import("@/lib/enums").TaxMode;
    revision: number;
    statusNote: string | null;
    notes: string | null;
    submittedById: string | null;
    submittedAt: Date | null;
    approvedById: string | null;
    approvedAt: Date | null;
    advanceAmount: import("decimal.js").Decimal;
    placeOfSupply: string | null;
    retentionPct: import("decimal.js").Decimal;
    poDate: Date;
    endDate: Date | null;
    advanceRecoveryPct: import("decimal.js").Decimal;
    clientPoNumber: string;
    deliveryTerms: string | null;
    originalTotal: import("decimal.js").Decimal | null;
    originalTaxable: import("decimal.js").Decimal | null;
}>;
  updateClientPo(actor: Actor, id: string, version: number, input: unknown): Promise<void>;
  clientPoAction(actor: Actor, id: string, action: CpoAction, opts: {
    version: number;
    note?: string | null;
}): Promise<void>;
  setMilestoneStatus(actor: Actor, milestoneId: string, status: "PENDING" | "BILLED" | "RECEIVED"): Promise<void>;
  getClientPo(actor: Actor, id: string): Promise<{
    cpo: {
        taxable: string;
        taxAmount: string;
        total: string;
        originalTotal: string | null;
        retentionPct: string;
        advanceAmount: string;
        advanceRecoveryPct: string;
        lines: {
            quantity: string;
            rate: string;
            discountPct: string;
            gstRate: string;
            taxable: string;
            taxAmount: string;
            total: string;
            progress: {
                ordered: string;
                delivered: string;
                claimed: string;
                certified: string;
            };
            billable: string;
            id: string;
            description: string;
            itemId: string | null;
            /** Brands allowed for the item (carried into sales orders), with their names for "Make: A / B". */
            allowedItemBrandIds: string[];
            allowedBrands: string[];
            unit: string;
            lineNo: number;
            hsnSac: string | null;
            clientPoId: string;
            boqRef: string | null;
        }[];
        milestones: {
            percent: string | null;
            amount: string | null;
            id: string;
            name: string;
            status: string;
            dueDate: Date | null;
            clientPoId: string;
            sortOrder: number;
        }[];
        salesOrders: {
            total: string;
            number: string;
            id: string;
            status: import("@/lib/enums").SoStatus;
            orderDate: Date;
        }[];
        raBills: {
            claimedAmount: string;
            certifiedAmount: string;
            netPayable: string;
            number: string;
            id: string;
            status: import("@/lib/enums").RaBillStatus;
            raNumber: number;
            billDate: Date;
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
            paymentTermsDays: number | null;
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
        revisions: ({
            createdBy: {
                fullName: string;
            };
        } & {
            id: string;
            createdAt: Date;
            createdById: string;
            reason: string;
            clientPoId: string;
            revision: number;
            snapshot: import("@/lib/json").JsonValue;
            isVariation: boolean;
        })[];
        number: string;
        id: string;
        organizationId: string;
        createdAt: Date;
        updatedAt: Date;
        createdById: string;
        startDate: Date | null;
        status: import("@/lib/enums").ContractStatus;
        projectId: string;
        scope: string | null;
        version: number;
        partyId: string;
        paymentTerms: string | null;
        taxMode: import("@/lib/enums").TaxMode;
        revision: number;
        statusNote: string | null;
        notes: string | null;
        submittedById: string | null;
        submittedAt: Date | null;
        approvedById: string | null;
        approvedAt: Date | null;
        placeOfSupply: string | null;
        poDate: Date;
        endDate: Date | null;
        clientPoNumber: string;
        deliveryTerms: string | null;
        originalTaxable: import("decimal.js").Decimal | null;
    };
    summary: {
        contract: string;
        original: string | null;
        variation: string;
        certified: string;
        received: string;
        outstanding: string;
    };
    can: {
        edit: boolean;
        submit: boolean;
        approve: boolean;
        approveBlockedReason: string | null;
        amend: boolean;
        requestChange: boolean;
        close: boolean;
        cancel: boolean;
        salesOrder: boolean;
        raBill: boolean;
        milestones: boolean;
    };
}>;
  listClientPos(actor: Actor, raw: unknown): Promise<{
    total: number;
    page: number;
    pageSize: number;
    rows: {
        id: string;
        number: string;
        clientPoNumber: string;
        revision: number;
        status: import("@/lib/enums").ContractStatus;
        poDate: string;
        total: string;
        party: {
            id: string;
            name: string;
        };
        project: {
            id: string;
            code: string;
        };
    }[];
    byStatus: Record<string, {
        count: number;
        total: string;
    }>;
}>;
  clientPoOptions(actor: Actor, opts?: {
    projectId?: string;
}): Promise<{
    id: string;
    label: string;
    hint: string;
    projectId: string;
    partyId: string;
}[]>;
  clientPoAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
}
