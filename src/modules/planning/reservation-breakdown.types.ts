// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of reservation-breakdown.
import { type Actor } from "@/lib/permissions/definitions";

export interface Api {
  stockBreakdown(actor: Actor, opts: {
    itemBrandId: string;
    projectId?: string | null;
}): Promise<{
    item: string;
    unit: string;
    warehouseOnHand: string;
    atSites: string;
    reservedForThisProject: {
        quantity: string;
        salesOrders: string[];
    };
    reservedForOthers: {
        projectId: string;
        code: string;
        name: string;
        quantity: string;
        salesOrders: string[];
    }[];
    reservedForOthersTotal: string;
    free: string;
}>;
}
