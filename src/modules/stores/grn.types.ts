// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of grn.
// Runtime constants that lived in the old file (must exist in grn.shared.ts): grnSchema, grnListQuerySchema
import type { z } from "zod";
import type { grnSchema } from "./grn.shared";
import { type Actor } from "@/lib/permissions/definitions";
import type { EntityAccess } from "@/modules/documents/access";
export type GrnInput = z.input<typeof grnSchema>;

export interface Api {
  createGrn(actor: Actor, input: unknown): Promise<{
    duplicate: boolean;
    number: string;
    id: string;
}>;
  updateGrn(actor: Actor, id: string, version: number, input: unknown): Promise<void>;
  postGrn(actor: Actor, id: string, version: number): Promise<void>;
  grnAction(actor: Actor, id: string, action: "submit" | "reject" | "cancel" | "reverse", opts: {
    version: number;
    note?: string | null;
}): Promise<void>;
  pendingDeliveries(actor: Actor, projectId?: string): Promise<({
    kind: "po";
    id: string;
    number: string;
    party: string;
    project: {
        id: string;
        code: string;
    } | null;
    location: string;
    expectedDate: string | null;
    overdue: boolean;
    pendingLines: number;
    pendingQty: string;
    inProgress: number;
    status: import("@/lib/enums").PoStatus;
} | {
    kind: "challan";
    id: string;
    number: string;
    party: string;
    project: {
        id: string;
        code: string;
    } | null;
    location: string;
    expectedDate: string | null;
    overdue: boolean;
    pendingLines: number;
    pendingQty: string;
    inProgress: number;
    status: import("@/lib/enums").ChallanStatus;
})[]>;
  receiptSource(actor: Actor, kind: "po" | "challan", id: string): Promise<{
    kind: "challan" | "po";
    id: string;
    number: string;
    status: import("@/lib/enums").PoStatus;
    party: string;
    location: string;
    locationId: string;
    locationOptions: {
        id: string;
        name: string;
        kind: "site" | "warehouse";
    }[];
    project: {
        id: string;
        name: string;
        code: string;
    } | null;
    lines: {
        sourceLineId: string;
        itemBrandId: string;
        item: {
            name: string;
            code: string;
            unit: string;
        };
        image: string;
        brand: string;
        ordered: string;
        alreadyAccepted: string;
        expected: string;
    }[];
} | {
    kind: "challan" | "po";
    id: string;
    number: string;
    status: import("@/lib/enums").ChallanStatus;
    party: string;
    location: string;
    locationId: string | null;
    locationOptions: {
        id: string;
        name: string;
        kind: "site" | "warehouse";
    }[];
    project: {
        id: string;
        name: string;
        code: string;
    } | null;
    lines: {
        sourceLineId: string;
        itemBrandId: string;
        item: {
            name: string;
            code: string;
            unit: string;
        };
        image: string;
        brand: string;
        ordered: string;
        alreadyAccepted: string;
        expected: string;
    }[];
}>;
  getGrn(actor: Actor, id: string): Promise<{
    proof: import("./proof-rules").ProofStatus;
    grn: {
        latitude: string | null;
        longitude: string | null;
        lines: {
            expectedQty: string;
            receivedQty: string;
            acceptedQty: string;
            damagedQty: string;
            rejectedQty: string;
            billedQty: string;
            shortQty: string;
            unitCost: string | null;
            itemBrand: {
                item: {
                    id: string;
                    name: string;
                    code: string;
                    unit: string;
                };
                brand: {
                    name: string;
                };
            };
            id: string;
            itemId: string;
            itemBrandId: string;
            remarks: string | null;
            lineNo: number;
            poLineId: string | null;
            challanLineId: string | null;
            grnId: string;
        }[];
        project: {
            id: string;
            name: string;
            code: string;
        } | null;
        party: {
            id: string;
            name: string;
        } | null;
        directChallan: { id: string; number: string } | null;
        challan: {
            number: string;
            id: string;
        } | null;
        createdBy: {
            id: string;
            fullName: string;
        };
        location: {
            id: string;
            name: string;
        };
        reversedBy: {
            id: string;
            fullName: string;
        } | null;
        submittedBy: {
            id: string;
            fullName: string;
        } | null;
        po: {
            number: string;
            id: string;
        } | null;
        postedBy: {
            id: string;
            fullName: string;
        } | null;
        number: string;
        id: string;
        organizationId: string;
        createdAt: Date;
        updatedAt: Date;
        createdById: string;
        status: import("@/lib/enums").GrnStatus;
        projectId: string | null;
        version: number;
        locationId: string;
        remarks: string | null;
        partyId: string | null;
        statusNote: string | null;
        submittedById: string | null;
        submittedAt: Date | null;
        poId: string | null;
        challanId: string | null;
        receiptDate: Date;
        supplierChallanNo: string | null;
        supplierInvoiceNo: string | null;
        vehicleNo: string | null;
        receivedByName: string | null;
        clientKey: string | null;
        postedById: string | null;
        postedAt: Date | null;
        reversedById: string | null;
        reversedAt: Date | null;
    };
    can: {
        edit: boolean;
        submit: boolean;
        post: boolean;
        postBlockedReason: string | null;
        reject: boolean;
        cancel: boolean;
        reverse: boolean;
        requestChange: boolean;
    };
}>;
  listGrns(actor: Actor, raw: unknown): Promise<{
    total: number;
    page: number;
    pageSize: number;
    query: {
        page: number;
        pageSize: number;
        q?: string | undefined;
        status?: string | undefined;
        projectId?: string | undefined;
        poId?: string | undefined;
        discrepancy?: "1" | undefined;
    };
    rows: {
        discrepancy: boolean;
        _count: {
            lines: number;
        };
        project: {
            id: string;
            code: string;
        } | null;
        party: {
            name: string;
        } | null;
        challan: {
            number: string;
            id: string;
        } | null;
        createdBy: {
            fullName: string;
        };
        location: {
            name: string;
        };
        po: {
            number: string;
            id: string;
        } | null;
        number: string;
        id: string;
        organizationId: string;
        createdAt: Date;
        updatedAt: Date;
        createdById: string;
        status: import("@/lib/enums").GrnStatus;
        projectId: string | null;
        version: number;
        locationId: string;
        remarks: string | null;
        partyId: string | null;
        statusNote: string | null;
        submittedById: string | null;
        submittedAt: Date | null;
        poId: string | null;
        challanId: string | null;
        receiptDate: Date;
        supplierChallanNo: string | null;
        supplierInvoiceNo: string | null;
        vehicleNo: string | null;
        receivedByName: string | null;
        latitude: import("decimal.js").default | null;
        longitude: import("decimal.js").default | null;
        clientKey: string | null;
        postedById: string | null;
        postedAt: Date | null;
        reversedById: string | null;
        reversedAt: Date | null;
    }[];
    byStatus: Record<string, number>;
}>;
  grnAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
}
