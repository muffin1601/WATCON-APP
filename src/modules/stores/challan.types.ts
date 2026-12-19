// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of challan.
// Runtime constants that lived in the old file (must exist in challan.shared.ts): CHALLAN_TYPES, challanSchema, CHALLAN_TYPE_LABELS, challanListQuerySchema
import type { z } from "zod";
import type { challanSchema } from "./challan.shared";
import { type Actor } from "@/lib/permissions/definitions";
import type { EntityAccess } from "@/modules/documents/access";
export type ChallanInput = z.input<typeof challanSchema>;

export interface Api {
  createChallan(actor: Actor, input: unknown): Promise<{
    number: string;
    type: import("@/lib/enums").ChallanType;
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    createdById: string;
    status: import("@/lib/enums").ChallanStatus;
    projectId: string | null;
    transporter: string | null;
    version: number;
    remarks: string | null;
    soId: string | null;
    partyId: string | null;
    statusNote: string | null;
    expectedDate: Date | null;
    poId: string | null;
    vehicleNo: string | null;
    clientKey: string | null;
    fromLocationId: string | null;
    toLocationId: string | null;
    dispatchDate: Date | null;
    deliveredDate: Date | null;
    lrNumber: string | null;
    driverName: string | null;
    driverPhone: string | null;
    senderName: string | null;
    receiverName: string | null;
    dispatchedById: string | null;
    dispatchedAt: Date | null;
}>;
  challanAction(actor: Actor, id: string, action: "dispatch" | "deliver" | "cancel" | "close_discrepancy", opts: {
    version: number;
    note?: string | null;
    resolution?: "RETURN" | "WRITE_OFF";
    deliveredDate?: string | null;
    receiverName?: string | null;
}): Promise<void>;
  getChallan(actor: Actor, id: string): Promise<{
    challan: {
        lines: {
            quantity: string;
            receivedQty: string;
            damagedQty: string;
            writtenOffQty: string;
            inTransit: string;
            itemBrand: {
                item: {
                    id: string;
                    name: string;
                    code: string;
                    unit: string;
                    hsnCode: string | null;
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
            challanId: string;
            poLineId: string | null;
            soLineId: string | null;
        }[];
        project: {
            id: string;
            name: string;
            code: string;
        } | null;
        party: {
            id: string;
            name: string;
            address: string | null;
            gstin: string | null;
        } | null;
        shipTo: import("@/modules/parties/addresses").AddressSnapshot | null;
        billTo: import("@/modules/parties/addresses").AddressSnapshot | null;
        direct: boolean;
        supplier: { id: string; name: string; address: string | null; city: string | null; gstin: string | null; stateCode: string | null } | null;
        directGrn: { id: string; number: string } | null;
        createdBy: {
            fullName: string;
        };
        grns: {
            number: string;
            id: string;
            status: import("@/lib/enums").GrnStatus;
            receiptDate: Date;
        }[];
        so: {
            number: string;
            id: string;
        } | null;
        po: {
            number: string;
            id: string;
        } | null;
        toLocation: {
            id: string;
            name: string;
            address: string | null;
        } | null;
        fromLocation: {
            id: string;
            name: string;
            address: string | null;
        } | null;
        dispatchedBy: {
            fullName: string;
        } | null;
        number: string;
        type: import("@/lib/enums").ChallanType;
        id: string;
        organizationId: string;
        createdAt: Date;
        updatedAt: Date;
        createdById: string;
        status: import("@/lib/enums").ChallanStatus;
        projectId: string | null;
        transporter: string | null;
        version: number;
        remarks: string | null;
        soId: string | null;
        partyId: string | null;
        statusNote: string | null;
        expectedDate: Date | null;
        poId: string | null;
        vehicleNo: string | null;
        clientKey: string | null;
        fromLocationId: string | null;
        toLocationId: string | null;
        dispatchDate: Date | null;
        deliveredDate: Date | null;
        lrNumber: string | null;
        driverName: string | null;
        driverPhone: string | null;
        senderName: string | null;
        receiverName: string | null;
        dispatchedById: string | null;
        dispatchedAt: Date | null;
    };
    internal: boolean;
    /** Client delivery waiting for its signed challan / POD before it can be confirmed. */
    podMissing: boolean;
    /** Direct supply draft without the supplier's delivery challan / invoice (needed to dispatch). */
    supplierProofMissing: boolean;
    can: {
        dispatch: boolean;
        cancel: boolean;
        deliver: boolean;
        receive: boolean;
        closeDiscrepancy: boolean;
        writeOff: boolean;
    };
}>;
  listChallans(actor: Actor, raw: unknown): Promise<{
    total: number;
    page: number;
    pageSize: number;
    query: {
        page: number;
        pageSize: number;
        q?: string | undefined;
        status?: string | undefined;
        type?: "RETURN_TO_SUPPLIER" | "CLIENT_DELIVERY" | "ISSUE_TO_SITE" | "SITE_TO_SITE" | "RETURN_TO_STORE" | undefined;
        projectId?: string | undefined;
    };
    rows: ({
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
        toLocation: {
            name: string;
        } | null;
        fromLocation: {
            name: string;
        } | null;
    } & {
        number: string;
        type: import("@/lib/enums").ChallanType;
        id: string;
        organizationId: string;
        createdAt: Date;
        updatedAt: Date;
        createdById: string;
        status: import("@/lib/enums").ChallanStatus;
        projectId: string | null;
        transporter: string | null;
        version: number;
        remarks: string | null;
        soId: string | null;
        partyId: string | null;
        statusNote: string | null;
        expectedDate: Date | null;
        poId: string | null;
        vehicleNo: string | null;
        clientKey: string | null;
        fromLocationId: string | null;
        toLocationId: string | null;
        dispatchDate: Date | null;
        deliveredDate: Date | null;
        lrNumber: string | null;
        driverName: string | null;
        driverPhone: string | null;
        senderName: string | null;
        receiverName: string | null;
        dispatchedById: string | null;
        dispatchedAt: Date | null;
    })[];
    byStatus: Record<string, number>;
}>;
  challanAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
  challanFormData(actor: Actor): Promise<{
    stock: {
        itemBrandId: string;
        locationId: string;
        onHand: string;
    }[];
    pos: {
        number: string;
        id: string;
        projectId: string | null;
        partyId: string;
        /** Item–brands still to be received on the PO (direct-from-supplier challans deliver within these). */
        lines: { itemBrandId: string; pending: string }[];
    }[];
    sos: {
        id: string;
        number: string;
        partyId: string;
        projectId: string;
        lines: {
            itemBrandId: string;
            /** Brands allowed on the line: any of them may be delivered against it. */
            brands: string[];
            pending: string;
        }[];
    }[];
}>;
}
