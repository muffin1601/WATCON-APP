import { can, type Actor } from "@/lib/permissions/definitions";

export function partyCapabilities(actor: Actor) {
  return { canView: can(actor, "parties.view"), canManage: can(actor, "parties.manage") };
}
