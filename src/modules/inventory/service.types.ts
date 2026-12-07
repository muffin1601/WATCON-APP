// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of service.
import { type Actor } from "@/lib/permissions/definitions";
export type EvidenceFile = {
    fileName: string;
    bytes: Uint8Array;
};

export interface Api {
  inventoryCapabilities(actor: Actor): {
    canView: boolean;
    canManage: boolean;
    canPost: boolean;
    canAdjust: boolean;
};
  listItems(actor: Actor, rawQuery: unknown): Promise<{
    page: number;
    pageSize: number;
    query: {
        sort: "name" | "createdAt" | "code" | "category";
        dir: "desc" | "asc";
        page: number;
        pageSize: number;
        q?: string | undefined;
        status?: "ACTIVE" | "INACTIVE" | undefined;
        category?: string | undefined;
    };
    total: number;
    rows: {
        brandCount: number;
        totalStock: string;
        id: string;
        name: string;
        description: string | null;
        code: string;
        status: import("@/lib/enums").RecordStatus;
        category: string | null;
        unit: string;
    }[];
}>;
  listItemCategories(actor: Actor): Promise<string[]>;
  getItem(actor: Actor, id: string, rawLedgerQuery?: unknown): Promise<{
    item: {
        id: string;
        name: string;
        description: string | null;
        createdAt: Date;
        updatedAt: Date;
        code: string;
        status: import("@/lib/enums").RecordStatus;
        createdBy: {
            fullName: string;
        } | null;
        category: string | null;
        unit: string;
        images: {
            path: string;
            id: string;
        }[];
    };
    positions: {
        opening: string;
        inward: string;
        outward: string;
        closing: string;
        id: string;
        brand: {
            id: string;
            name: string;
            code: string;
            status: import("@/lib/enums").RecordStatus;
        };
        currentQty: string;
        transactionCount: number;
    }[];
    ledger: {
        page: number;
        pageSize: number;
        total: number;
        rows: {
            quantity: string;
            balanceAfter: string;
            type: import("@/lib/enums").StockTxnType;
            id: string;
            createdAt: Date;
            project: {
                id: string;
                code: string;
            } | null;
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
            code: string;
            createdBy: {
                fullName: string;
            };
            location: {
                id: string;
                name: string;
            };
            direction: import("@/lib/enums").StockDirection;
            txnDate: Date;
            reference: string | null;
            remarks: string | null;
            reason: string | null;
            sourceType: string | null;
            sourceId: string | null;
            reversedBy: {
                id: string;
            } | null;
        }[];
    };
    capabilities: {
        canView: boolean;
        canManage: boolean;
        canPost: boolean;
        canAdjust: boolean;
    };
}>;
  createItem(actor: Actor, input: unknown): Promise<{
    id: string;
    organizationId: string;
    name: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string | null;
    status: import("@/lib/enums").RecordStatus;
    category: string | null;
    unit: string;
    hsnCode: string | null;
    gstRate: import("decimal.js").default | null;
}>;
  updateItem(actor: Actor, id: string, input: unknown): Promise<{
    id: string;
    organizationId: string;
    name: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string | null;
    status: import("@/lib/enums").RecordStatus;
    category: string | null;
    unit: string;
    hsnCode: string | null;
    gstRate: import("decimal.js").default | null;
}>;
  setItemStatus(actor: Actor, id: string, status: "ACTIVE" | "INACTIVE"): Promise<{
    id: string;
    name: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    status: import("@/lib/enums").RecordStatus;
    createdBy: {
        fullName: string;
    } | null;
    category: string | null;
    unit: string;
    images: {
        path: string;
        id: string;
    }[];
} | {
    id: string;
    organizationId: string;
    name: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string | null;
    status: import("@/lib/enums").RecordStatus;
    category: string | null;
    unit: string;
    hsnCode: string | null;
    gstRate: import("decimal.js").default | null;
}>;
  listBrands(actor: Actor, rawQuery: unknown): Promise<{
    page: number;
    pageSize: number;
    query: {
        sort: "name" | "createdAt" | "code";
        dir: "desc" | "asc";
        page: number;
        pageSize: number;
        q?: string | undefined;
        status?: "ACTIVE" | "INACTIVE" | undefined;
    };
    total: number;
    rows: {
        itemCount: number;
        id: string;
        name: string;
        description: string | null;
        code: string;
        status: import("@/lib/enums").RecordStatus;
    }[];
}>;
  listBrandOptions(actor: Actor): Promise<{
    id: string;
    name: string;
    code: string;
    status: import("@/lib/enums").RecordStatus;
}[]>;
  createBrand(actor: Actor, input: unknown): Promise<{
    id: string;
    organizationId: string;
    name: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string | null;
    status: import("@/lib/enums").RecordStatus;
}>;
  updateBrand(actor: Actor, id: string, input: unknown): Promise<{
    id: string;
    organizationId: string;
    name: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string | null;
    status: import("@/lib/enums").RecordStatus;
}>;
  setBrandStatus(actor: Actor, id: string, status: "ACTIVE" | "INACTIVE"): Promise<{
    id: string;
    organizationId: string;
    name: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string | null;
    status: import("@/lib/enums").RecordStatus;
}>;
  linkBrand(actor: Actor, input: unknown): Promise<{
    item: {
        code: string;
    };
    brand: {
        name: string;
    };
} & {
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    itemId: string;
    brandId: string;
    currentQty: import("decimal.js").default;
    reorderLevel: import("decimal.js").default | null;
    targetStock: import("decimal.js").default | null;
    lastPurchaseRate: import("decimal.js").default | null;
    preferredSupplierId: string | null;
}>;
  unlinkBrand(actor: Actor, itemBrandId: string): Promise<void>;
  listStockPositionOptions(actor: Actor): Promise<{
    id: string;
    itemCode: string;
    itemName: string;
    brandName: string;
    unit: string;
    currentQty: string;
}[]>;
  postStockMovement(actor: Actor, input: unknown, evidence?: EvidenceFile | null): Promise<{
    txn: ReturnType<(t: {
        type: import("@/lib/enums").StockTxnType;
        id: string;
        code: string;
        quantity: import("decimal.js").default;
        itemBrandId: string;
        locationId: string;
        direction: import("@/lib/enums").StockDirection;
        balanceAfter: import("decimal.js").default;
        txnDate: Date;
    }) => {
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
    duplicate: boolean;
}>;
  getStockSummary(actor: Actor, rawQuery: unknown): Promise<{
    page: number;
    pageSize: number;
    query: {
        page: number;
        pageSize: number;
        q?: string | undefined;
        itemId?: string | undefined;
        brandId?: string | undefined;
        category?: string | undefined;
        from?: string | undefined;
        to?: string | undefined;
    };
    total: number;
    rows: {
        opening: string;
        inward: string;
        outward: string;
        closing: string;
        id: string;
        item: {
            id: string;
            name: string;
            code: string;
            status: import("@/lib/enums").RecordStatus;
            category: string | null;
            unit: string;
        };
        brand: {
            id: string;
            name: string;
            status: import("@/lib/enums").RecordStatus;
        };
        currentQty: string;
    }[];
}>;
  getLedger(actor: Actor, rawQuery: unknown): Promise<{
    page: number;
    pageSize: number;
    query: {
        page: number;
        pageSize: number;
        q?: string | undefined;
        itemId?: string | undefined;
        brandId?: string | undefined;
        type?: "OPENING" | "INWARD" | "OUTWARD" | "ADJUSTMENT" | "RECEIPT" | "TRANSFER_OUT" | "TRANSFER_IN" | "RETURN_TO_SUPPLIER" | "CLIENT_DELIVERY" | "CONSUMPTION" | "WRITE_OFF" | "REVERSAL" | undefined;
        locationId?: string | undefined;
        projectId?: string | undefined;
        from?: string | undefined;
        to?: string | undefined;
    };
    total: number;
    rows: {
        quantity: string;
        balanceAfter: string;
        type: import("@/lib/enums").StockTxnType;
        id: string;
        createdAt: Date;
        project: {
            id: string;
            code: string;
        } | null;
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
        code: string;
        createdBy: {
            fullName: string;
        };
        location: {
            id: string;
            name: string;
        };
        direction: import("@/lib/enums").StockDirection;
        txnDate: Date;
        reference: string | null;
        remarks: string | null;
        reason: string | null;
        sourceType: string | null;
        sourceId: string | null;
        reversedBy: {
            id: string;
        } | null;
    }[];
}>;
}
