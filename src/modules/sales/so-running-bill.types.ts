// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of so-running-bill.
// Runtime constants that lived in the old file (must exist in so-running-bill.shared.ts): soRunningBillSchema, totalPayable
import { z } from "zod";
import type { Actor } from "@/lib/permissions/definitions";
export type SoLinePosition = {
    soLineId: string;
    lineNo: number;
    kind: "MATERIAL" | "SERVICE" | "INSTALLATION";
    description: string;
    unit: string;
    hsnSac: string | null;
    contractQty: string;
    delivered: string;
    billed: string;
    /** Most that can be billed now (contract and, for material, delivery limits). */
    billable: string;
    rate: string;
    gstRate: string;
};

export interface Api {
  generateSoRunningBill(actor: Actor, input: unknown): Promise<{
    id: string;
    number: string;
    consolidated: boolean;
}>;
  soRunningBillPreview(actor: Actor, soId: string): Promise<{
    draft: {
        number: string;
        id: string;
    } | null;
    lines: SoLinePosition[];
    statement: {
        previousValue: string;
        previousBilled: string;
        previousOutstanding: string;
        receivedToDate: string;
        advanceAvailable: string;
        /** Recovery % of this order's latest bill (default for the next one); null = none yet. */
        advanceRecoveryPct: string | null;
        hasFinal: boolean;
        finalShortageCredit: string;
        finalShortageNote: string | null;
    };
    previousBills: {
        id: string;
        number: string;
        raNumber: number;
        status: import("@/lib/enums").RaBillStatus;
        billDate: string;
        netPayable: string;
    }[];
}>;
}
