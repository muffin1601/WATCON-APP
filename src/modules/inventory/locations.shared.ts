import { z } from "zod";
import { can, type Actor } from "@/lib/permissions/definitions";
import { optionalText, text, uuid } from "@/lib/validations/common";

export const locationSchema = z.object({
  name: text("Name", 120, 2),
  type: z.enum(["WAREHOUSE", "SITE"]),
  projectId: uuid.optional().nullable().or(z.literal("")).transform((v) => (v ? v : null)),
  address: optionalText("Address", 500),
  status: z.enum(["ACTIVE", "INACTIVE"]).default("ACTIVE"),
});

export function locationCapabilities(actor: Actor) {
  return { canManageLocations: can(actor, "locations.manage"), canReserve: can(actor, "stock.reserve"), canConsume: can(actor, "stock.consume"), canReverse: can(actor, "stock.adjust") };
}
