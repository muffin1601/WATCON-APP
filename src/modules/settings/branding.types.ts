// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of branding.
import { z } from "zod";
import type { brandingSchema } from "./branding.shared";
import { type Actor } from "@/lib/permissions/definitions";
export type Branding = z.output<typeof brandingSchema>;

export interface Api {
  getBranding(organizationId: string): Promise<Branding>;
  updateBranding(actor: Actor, input: unknown): Promise<void>;
}
