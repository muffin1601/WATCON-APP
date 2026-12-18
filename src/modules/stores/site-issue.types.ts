// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of site-issue.
// Runtime constants that lived in the old file (must exist in site-issue.shared.ts): siteIssueSchema
import type { z } from "zod";
import type { Actor } from "@/lib/permissions/definitions";
export type SiteIssueRow = {
    /** Unique per row: requirement + brand (a requirement covers every brand allowed for its item). */
    rowKey: string;
    requirementId: string;
    itemBrandId: string;
    /** How many brands the requirement allows (rows of one requirement share required / issued / remaining). */
    brandCount: number;
    item: {
        id: string;
        code: string;
        name: string;
        unit: string;
        image: string | null;
    };
    brand: string;
    salesOrder: {
        id: string;
        number: string;
    } | null;
    /** Confirmed orders of the project carrying this material — a choice is offered when there are several. */
    orders: {
        soLineId: string;
        number: string;
        quantity: string;
    }[];
    required: string;
    issued: string;
    inTransit: string;
    remaining: string;
    atWarehouse: string;
    reservedForProject: string;
    available: string;
    suggested: string;
};

export interface Api {
  siteIssueData(actor: Actor, projectId: string, fromLocationId?: string | null): Promise<{
    project: {
        id: string;
        name: string;
        code: string;
        siteAddress: string;
        archivedAt: Date | null;
    };
    warehouses: {
        id: string;
        name: string;
        code: string;
    }[];
    fromLocationId: string;
    rows: SiteIssueRow[];
}>;
  issueMaterialToSite(actor: Actor, input: unknown): Promise<{
    duplicate: boolean;
    number: string;
    id: string;
    status: import("@/lib/enums").ChallanStatus;
}>;
}
