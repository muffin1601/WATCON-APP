// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of ordering.
// Runtime constants that lived in the old file (must exist in ordering.shared.ts): planLine, planPoSchema, planRfqSchema
import type { Actor } from "@/lib/permissions/definitions";

export interface Api {
  createPoFromPlanning(actor: Actor, input: unknown): Promise<{
    id: string;
    number: string;
}>;
  createRfqFromPlanning(actor: Actor, input: unknown): Promise<{
    id: string;
    number: string;
}>;
}
