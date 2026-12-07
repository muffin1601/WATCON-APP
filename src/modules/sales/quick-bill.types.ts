// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of quick-bill.
import type { Actor } from "@/lib/permissions/definitions";

export interface Api {
  acceptRaBill(actor: Actor, raBillId: string, input: unknown): Promise<{
    certified: boolean;
}>;
  raBillPaymentTarget(actor: Actor, raBillId: string): Promise<{
    invoiceId: string | null;
    projectId: string;
    partyId: string;
    soId: string | null;
    paidFromAdvance: boolean;
    invoiceNumber: string | null;
}>;
}
