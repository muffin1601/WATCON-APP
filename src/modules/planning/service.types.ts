// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of service.
// Runtime constants that lived in the old file (must exist in service.shared.ts): requirementSchema, generalQtySchema, PLAN_SCOPES, mrpQuerySchema, planningAttrSchema
import { type Actor } from "@/lib/permissions/definitions";
import { type MrpResult } from "./mrp";
export type MrpRow = {
    /** Stable row id: the requirement id, or `gen:<itemBrandId>` for a general-stock line without one yet. */
    rowKey: string;
    scope: "PROJECT" | "GENERAL";
    /**
     * Brands this row covers. Project rows are per item: every brand allowed on the Sales Order (any may be bought);
     * `itemBrandId` / `brand` are the first / all names joined. General-stock rows: just their one brand.
     */
    itemBrandIds: string[];
    brands: { id: string; itemBrandId: string; name: string }[];
    requirementId: string | null;
    project: {
        id: string;
        code: string;
        name: string;
    } | null;
    salesOrder: {
        id: string;
        number: string;
    } | null;
    itemBrandId: string;
    item: {
        id: string;
        code: string;
        name: string;
        unit: string;
        image: string | null;
    };
    brand: {
        id: string;
        name: string;
    };
    requiredQty: string;
    requiredBy: string | null;
    priority: string;
    reqStatus: string;
    notes: string | null;
    /** Issued to the project (received at / sent to site, incl. consumed); 0 for general stock. */
    issuedQty: string;
    /** Free warehouse stock (projects) / warehouse stock not reserved (general). */
    availableStock: string;
    /** Reserved for this project (projects) / warehouse stock reserved for projects (general). */
    reservedStock: string;
    totalPhysical: string;
    usable: string;
    reservedForOthers: string;
    projectReserved: string;
    freeStock: string;
    incoming: string;
    expectedDate: string | null;
    poPipeline: string;
    openPr: string;
    openRfq: string;
    issuedToSite: string;
    inTransit: string;
    receivedAtSite: string;
    siteStock: string;
    consumed: string;
    returned: string;
    damagedRejected: string;
    lastPurchaseRate: string | null;
    gstRate: string | null;
    estimatedCost: string | null;
    preferredSupplier: {
        id: string;
        name: string;
    } | null;
    reorderLevel: string | null;
    /** Most that may still be ordered for a project line (null = no cap: general stock). */
    maxOrderQty: string | null;
    minStock: string | null;
    targetStock: string | null;
    suggestedQty: string | null;
    manualQty: string | null;
    manualLeft: string | null;
} & MrpResult;
export type PlanOrderRow = {
    key: string;
    docType: "PR" | "RFQ" | "PO";
    docId: string;
    number: string;
    status: string;
    href: string;
    date: string;
    supplier: string | null;
    project: {
        id: string;
        code: string;
    } | null;
    item: {
        name: string;
        code: string;
        unit: string;
    };
    brand: string | null;
    quantity: string;
    /** Ordered (requisition) / accepted (PO); null for enquiries. */
    progress: string | null;
};

export interface Api {
  saveRequirement(actor: Actor, input: unknown): Promise<{
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    createdById: string;
    priority: import("@/lib/enums").Priority;
    status: import("@/lib/enums").RequirementStatus;
    projectId: string | null;
    version: number;
    itemId: string;
    itemBrandId: string;
    notes: string | null;
    requiredQty: import("decimal.js").default;
    requiredBy: Date | null;
    salesOrderLineId: string | null;
}>;
  addRequirementsFromSalesOrder(actor: Actor, projectId: string): Promise<{
    added: number;
    open: number;
}>;
  setRequirementStatus(actor: Actor, id: string, status: "OPEN" | "CLOSED" | "CANCELLED"): Promise<void>;
  setGeneralPurchaseQty(actor: Actor, input: unknown): Promise<{
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    createdById: string;
    priority: import("@/lib/enums").Priority;
    status: import("@/lib/enums").RequirementStatus;
    projectId: string | null;
    version: number;
    itemId: string;
    itemBrandId: string;
    notes: string | null;
    requiredQty: import("decimal.js").default;
    requiredBy: Date | null;
    salesOrderLineId: string | null;
} | null>;
  getMrp(actor: Actor, raw: unknown): Promise<{
    rows: MrpRow[];
    summary: {
        total: number;
        general: number;
        belowMinimum: number;
        shortage: number;
        toOrderLines: number;
        awaiting: number;
        delayed: number;
        alreadyOrdered: number;
        fulfilled: number;
        estimatedCost: string;
        unpricedLines: number;
    };
    query: {
        view: "open" | "all";
        scope: "project" | "all" | "general";
        projectId?: string | undefined;
        q?: string | undefined;
        status?: string | undefined;
    };
}>;
  listPlanningOrders(actor: Actor, raw: unknown): Promise<{
    rows: PlanOrderRow[];
    query: {
        view: "open" | "all";
        scope: "project" | "all" | "general";
        projectId?: string | undefined;
        q?: string | undefined;
        status?: string | undefined;
    };
}>;
  setPlanningAttributes(actor: Actor, itemBrandId: string, input: unknown): Promise<void>;
}
