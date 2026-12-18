// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of locations.
// Runtime constants that lived in the old file (must exist in locations.shared.ts): locationSchema
import type { z } from "zod";
import { type Actor } from "@/lib/permissions/definitions";
export type LocationOption = {
    id: string;
    code: string;
    name: string;
    type: string;
    projectId: string | null;
    status: string;
};
export type ItemBrandOption = {
    id: string;
    itemId: string;
    itemCode: string;
    itemName: string;
    brandName: string;
    unit: string;
    currentQty: string;
    hsnCode: string | null;
    gstRate: string | null;
    lastRate: string | null;
    /** The item's description / specs from the item list (filled into order lines when the item is picked). */
    itemDescription: string | null;
};

export interface Api {
  listLocationOptions(actor: Actor): Promise<LocationOption[]>;
  listLocations(actor: Actor): Promise<{
    positions: number;
    project: {
        id: string;
        name: string;
        code: string;
    } | null;
    type: import("@/lib/enums").LocationType;
    id: string;
    organizationId: string;
    name: string;
    isSystem: boolean;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    status: import("@/lib/enums").RecordStatus;
    address: string | null;
    projectId: string | null;
}[]>;
  createLocation(actor: Actor, input: unknown): Promise<{
    type: import("@/lib/enums").LocationType;
    id: string;
    organizationId: string;
    name: string;
    isSystem: boolean;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    status: import("@/lib/enums").RecordStatus;
    address: string | null;
    projectId: string | null;
}>;
  updateLocation(actor: Actor, id: string, input: unknown): Promise<{
    type: import("@/lib/enums").LocationType;
    id: string;
    organizationId: string;
    name: string;
    isSystem: boolean;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    status: import("@/lib/enums").RecordStatus;
    address: string | null;
    projectId: string | null;
}>;
  listLocationBalances(actor: Actor, raw: unknown): Promise<{
    total: number;
    page: number;
    pageSize: number;
    query: {
        page: number;
        pageSize: number;
        q?: string | undefined;
        locationId?: string | undefined;
        projectId?: string | undefined;
        brandId?: string | undefined;
        nonZero?: "0" | "1" | undefined;
    };
    rows: {
        id: string;
        itemBrandId: string;
        location: {
            type: import("@/lib/enums").LocationType;
            id: string;
            name: string;
        };
        item: {
            id: string;
            name: string;
            code: string;
            unit: string;
        };
        brand: {
            id: string;
            name: string;
        };
        onHand: string;
        reserved: string;
        available: string;
    }[];
}>;
  reserveStock(actor: Actor, input: unknown): Promise<{
    itemBrand: {
        item: {
            name: string;
        };
        brand: {
            name: string;
        };
    };
} & {
    id: string;
    organizationId: string;
    createdAt: Date;
    createdById: string;
    status: import("@/lib/enums").ReservationStatus;
    projectId: string;
    quantity: import("decimal.js").default;
    itemBrandId: string;
    locationId: string;
    notes: string | null;
    issuedQty: import("decimal.js").default;
    releasedAt: Date | null;
}>;
  releaseReservation(actor: Actor, id: string): Promise<{ count: number }>;
  listReservations(actor: Actor, opts?: {
    projectId?: string;
    status?: "ACTIVE" | "RELEASED" | "FULFILLED";
}): Promise<{
    id: string;
    project: {
        id: string;
        name: string;
        code: string;
    };
    location: string;
    item: {
        id: string;
        name: string;
        code: string;
        unit: string;
    };
    brand: string;
    quantity: string;
    issuedQty: string;
    open: string;
    status: import("@/lib/enums").ReservationStatus;
    notes: string | null;
    createdBy: string;
    createdAt: string;
}[]>;
  recordConsumption(actor: Actor, input: unknown): Promise<{
    duplicate: boolean;
    id: string;
    code: string;
}>;
  reverseStockEntry(actor: Actor, txnId: string, input: unknown): Promise<{
    quantity: string;
    balanceAfter: string;
    type: import("@/lib/enums").StockTxnType;
    id: string;
    code: string;
    itemBrandId: string;
    locationId: string;
    direction: import("@/lib/enums").StockDirection;
    txnDate: Date;
}>;
  locationCapabilities(actor: Actor): {
    canManageLocations: boolean;
    canReserve: boolean;
    canConsume: boolean;
    canReverse: boolean;
};
  itemBrandOptions(actor: Actor): Promise<ItemBrandOption[]>;
  stockTxnAccess(actor: Actor, id: string): Promise<import("@/modules/documents/access").EntityAccess | null>;
}
