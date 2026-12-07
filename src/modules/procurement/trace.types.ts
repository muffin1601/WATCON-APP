// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of trace.
import { type Actor } from "@/lib/permissions/definitions";
export type TracedDoc = {
    type: string;
    id: string;
    number: string;
    status: string;
    href: string;
};

export interface Api {
  traceSalesOrders(actor: Actor, opts: {
    prIds?: (string | null | undefined)[];
    prLineIds?: (string | null | undefined)[];
    requirementIds?: (string | null | undefined)[];
}): Promise<{
    number: string;
    id: string;
}[]>;
  procurementForSalesOrder(organizationId: string, projectId: string, itemBrandIds: string[]): Promise<TracedDoc[]>;
  procurementForRequisition(organizationId: string, prId: string): Promise<TracedDoc[]>;
  traceSalesOrdersForPoLines(actor: Actor, poLineIds: (string | null | undefined)[]): Promise<{
    number: string;
    id: string;
}[]>;
}
