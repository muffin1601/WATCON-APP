// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of overview.
// Runtime constants that lived in the old file (must exist in overview.shared.ts): overviewQuerySchema
import type { z } from "zod";
import { type Actor } from "@/lib/permissions/definitions";
export type OverviewRow = {
    itemBrandId: string;
    item: {
        id: string;
        code: string;
        name: string;
        unit: string;
    };
    brand: string;
    physical: string;
    reserved: string;
    available: string;
    incoming: string;
    inTransit: string;
    site: string;
    damaged: string;
    reorderLevel: string | null;
    targetStock: string | null;
    reorderQty: string;
};

export interface Api {
  stockOverview(actor: Actor, raw: unknown): Promise<{
    rows: OverviewRow[];
    total: number;
    page: number;
    pageSize: number;
    query: {
        filter: "all" | "reorder" | "in-stock";
        page: number;
        pageSize: number;
        q?: string | undefined;
    };
    reorderCount: number;
}>;
}
