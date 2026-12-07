// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of change-request.
import type { KINDS } from "./change-request.shared";
import { type Actor } from "@/lib/permissions/definitions";
export type ChangeRequestKind = keyof typeof KINDS;

export interface Api {
  requestChange(actor: Actor, input: unknown): Promise<{
    notified: number;
}>;
}
