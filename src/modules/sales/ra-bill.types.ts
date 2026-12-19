// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of ra-bill.
// Runtime constants that lived in the old file (must exist in ra-bill.shared.ts): raSchema, certifySchema, raListQuerySchema
import { z } from "zod";
import { type Actor } from "@/lib/permissions/definitions";
import type { EntityAccess } from "@/modules/documents/access";
export type RaAction = "submit_review" | "return" | "approve" | "dispute" | "resubmit" | "cancel";

export interface Api {
  createRaBill(actor: Actor, input: unknown): Promise<{
    number: string;
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    createdById: string;
    status: import("@/lib/enums").RaBillStatus;
    projectId: string;
    version: number;
    remarks: string | null;
    soId: string | null;
    partyId: string;
    clientPoId: string | null;
    taxMode: import("@/lib/enums").TaxMode;
    statusNote: string | null;
    submittedById: string | null;
    submittedAt: Date | null;
    netPayable: import("decimal.js").Decimal;
    retentionAmount: import("decimal.js").Decimal;
    advanceRecovery: import("decimal.js").Decimal;
    otherDeductions: import("decimal.js").Decimal;
    raNumber: number;
    previousValue: import("decimal.js").Decimal;
    previousBilled: import("decimal.js").Decimal;
    previousOutstanding: import("decimal.js").Decimal;
    receivedToDate: import("decimal.js").Decimal;
    isFinal: boolean;
    billDate: Date;
    periodFrom: Date;
    periodTo: Date;
    claimedAmount: import("decimal.js").Decimal;
    certifiedAmount: import("decimal.js").Decimal;
    retentionPct: import("decimal.js").Decimal;
    shortageCredit: import("decimal.js").Decimal;
    deductionNotes: string | null;
    gstAmount: import("decimal.js").Decimal;
    engineerCertifiedById: string | null;
    engineerCertifiedAt: Date | null;
    clientCertRef: string | null;
    clientCertDate: Date | null;
    certifiedById: string | null;
    disputeNote: string | null;
}>;
  updateRaBill(actor: Actor, id: string, version: number, input: unknown): Promise<void>;
  raBillAction(actor: Actor, id: string, action: RaAction, opts: {
    version: number;
    note?: string | null;
}): Promise<void>;
  certifyRaBill(actor: Actor, id: string, version: number, input: unknown): Promise<void>;
  getRaBill(actor: Actor, id: string): Promise<{
    payments: {
        paid: string;
        outstanding: string;
        certified: boolean;
        advanceHeld: string;
        claimsOutstanding: string;
        remainingClaim: string;
    } | null;
    bill: {
        claimedAmount: string;
        certifiedAmount: string;
        retentionPct: string;
        retentionAmount: string;
        advanceRecovery: string;
        advanceRecoveryPct: string | null;
        advanceRecoveryGst: string;
        billingMethod: "DELIVERY" | "TERMS";
        otherDeductions: string;
        shortageCredit: string;
        gstAmount: string;
        netPayable: string;
        gross: string;
        basis: "CPO" | "SO";
        /** Cumulative statement (sales-order bills). */
        statement: {
            previousValue: string;
            currentValue: string;
            cumulativeValue: string;
            previousBilled: string;
            currentBilling: string;
            previousOutstanding: string;
            receivedToDate: string;
            totalPayable: string;
        };
        previousBills: {
            id: string;
            number: string;
            raNumber: number;
            billDate: string;
            netPayable: string;
            received: string;
            outstanding: string;
        }[];
        certified: boolean;
        lines: {
            ref: {
                lineNo: number;
                boqRef: string | null;
                description: string;
                unit: string;
                hsnSac: string | null;
                kind: string;
            };
            deliveredQty: string;
            contractQty: string;
            prevCertifiedQty: string;
            rate: string;
            gstRate: string;
            claimedQty: string;
            claimedAmount: string;
            certifiedQty: string | null;
            certifiedAmount: string | null;
            /** Payment-milestone lines: the milestone % and the value it is taken of (null on quantity lines). */
            termPct: string | null;
            termBase: string | null;
            cumulativeQty: string;
            clientPoLine: {
                description: string;
                unit: string;
                lineNo: number;
                hsnSac: string | null;
                boqRef: string | null;
            } | null;
            soLine: {
                description: string;
                kind: import("@/lib/enums").SoLineKind;
                unit: string;
                lineNo: number;
                hsnSac: string | null;
            } | null;
            id: string;
            remarks: string | null;
            clientPoLineId: string | null;
            soLineId: string | null;
            raBillId: string;
            measurementRef: string | null;
        }[];
        project: {
            id: string;
            name: string;
            code: string;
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
        billTo: import("@/modules/parties/addresses").AddressSnapshot | null;
        shipTo: import("@/modules/parties/addresses").AddressSnapshot | null;
        placeOfSupply: string | null;
        clientPo: {
            number: string;
            id: string;
            advanceAmount: import("decimal.js").Decimal;
            retentionPct: import("decimal.js").Decimal;
            advanceRecoveryPct: import("decimal.js").Decimal;
            clientPoNumber: string;
        } | null;
        salesOrder: {
            number: string;
            id: string;
            clientPo: {
                number: string;
                id: string;
                clientPoNumber: string;
            } | null;
            total: import("decimal.js").Decimal;
        } | null;
        createdBy: {
            id: string;
            fullName: string;
        };
        engineerCertifiedBy: {
            fullName: string;
        } | null;
        certifiedBy: {
            fullName: string;
        } | null;
        number: string;
        id: string;
        organizationId: string;
        createdAt: Date;
        updatedAt: Date;
        createdById: string;
        status: import("@/lib/enums").RaBillStatus;
        projectId: string;
        version: number;
        remarks: string | null;
        soId: string | null;
        partyId: string;
        clientPoId: string | null;
        taxMode: import("@/lib/enums").TaxMode;
        statusNote: string | null;
        submittedById: string | null;
        submittedAt: Date | null;
        raNumber: number;
        previousValue: import("decimal.js").Decimal;
        previousBilled: import("decimal.js").Decimal;
        previousOutstanding: import("decimal.js").Decimal;
        receivedToDate: import("decimal.js").Decimal;
        isFinal: boolean;
        billDate: Date;
        periodFrom: Date;
        periodTo: Date;
        deductionNotes: string | null;
        engineerCertifiedById: string | null;
        engineerCertifiedAt: Date | null;
        clientCertRef: string | null;
        clientCertDate: Date | null;
        certifiedById: string | null;
        disputeNote: string | null;
    };
    can: {
        edit: boolean;
        refresh: boolean;
        submitReview: boolean;
        approve: boolean;
        approveBlockedReason: string | null;
        returnForCorrection: boolean;
        certify: boolean;
        dispute: boolean;
        resubmit: boolean;
        cancel: boolean;
        requestChange: boolean;
        /** One click: certify every line as claimed — the bill becomes receivable. */
        accept: boolean;
    };
}>;
  legacyClientPoBilling(actor: Actor, projectId?: string): Promise<{
    id: string;
    label: string;
    hint: string;
}[]>;
  raPrefill(actor: Actor, clientPoId: string): Promise<{
    clientPo: {
        id: string;
        number: string;
        clientPoNumber: string;
        project: {
            name: string;
            code: string;
        };
        party: string;
        retentionPct: string;
        advanceAmount: string;
        advanceRecoveryPct: string;
    };
    nextRa: number;
    pendingBills: number;
    periodFrom: string;
    lines: {
        clientPoLineId: string;
        lineNo: number;
        boqRef: string | null;
        description: string;
        unit: string;
        contractQty: string;
        prevCertifiedQty: string;
        billedQty: string;
        leftQty: string;
        rate: string;
        gstRate: string;
    }[];
}>;
  listRaBills(actor: Actor, raw: unknown): Promise<{
    total: number;
    page: number;
    pageSize: number;
    rows: {
        id: string;
        number: string;
        raNumber: number;
        status: import("@/lib/enums").RaBillStatus;
        billDate: string;
        claimed: string;
        certified: string;
        net: string;
        party: {
            id: string;
            name: string;
        };
        project: {
            id: string;
            code: string;
        };
        clientPo: {
            number: string;
            id: string;
        } | null;
        salesOrder: {
            number: string;
            id: string;
        } | null;
        contract: {
            id: string;
            number: string;
            href: string;
        } | null;
    }[];
    byStatus: Record<string, {
        count: number;
        claimed: string;
        certified: string;
    }>;
}>;
  raBillAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
}
