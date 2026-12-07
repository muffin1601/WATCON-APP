// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of project-access.
import { type Actor } from "@/lib/permissions/definitions";
import type { EntityAccess } from "@/modules/documents/access";

export interface Api {
  projectAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
}
