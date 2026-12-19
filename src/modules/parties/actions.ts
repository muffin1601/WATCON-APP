"use server";

import { runAction } from "@/lib/actions";
import { savePartyAddress, setPartyAddressStatus } from "./addresses.fs";
import { createParty, updateParty } from "./service";

export async function createPartyAction(input: unknown) {
  return runAction(async (actor) => ({ id: (await createParty(actor, input)).id }), ["/parties"]);
}

export async function updatePartyAction(id: string, input: unknown) {
  return runAction(async (actor) => ({ id: (await updateParty(actor, String(id), input)).id }), ["/parties"]);
}

export async function savePartyAddressAction(partyId: string, addressId: string | null, input: unknown) {
  return runAction((actor) => savePartyAddress(actor, String(partyId), addressId ? String(addressId) : null, input), ["/parties", "/sales-orders"]);
}

export async function setPartyAddressStatusAction(partyId: string, addressId: string, status: "ACTIVE" | "INACTIVE") {
  return runAction((actor) => setPartyAddressStatus(actor, String(partyId), String(addressId), status === "ACTIVE" ? "ACTIVE" : "INACTIVE"), ["/parties", "/sales-orders"]);
}
