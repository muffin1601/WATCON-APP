import "server-only";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { COL } from "@/lib/firebase/paths";
import { auditTx, newId, nowTs, ref, touch } from "@/lib/firebase/store";
import type { Actor } from "@/lib/permissions/definitions";
import { parseInput, requirePermission } from "@/modules/commercial/core";
import { ADDRESS_KIND_LABEL, MAX_ADDRESSES, addressesOf, canBill, canDeliver, partyAddressSchema, type PartyAddress } from "./addresses";

/**
 * Client address book writes. The book lives on the party document (`addresses[]`), so a change and the
 * "only one default billing / delivery address" rule are applied atomically in one transaction.
 */

/** Keeps at most one default of each kind, and only on active addresses that can serve that role. */
function normaliseDefaults(book: PartyAddress[], keep: { billing?: string; delivery?: string }): PartyAddress[] {
  return book.map((a) => ({
    ...a,
    isDefaultBilling: a.status === "ACTIVE" && canBill(a) && a.isDefaultBilling && (!keep.billing || a.id === keep.billing),
    isDefaultDelivery: a.status === "ACTIVE" && canDeliver(a) && a.isDefaultDelivery && (!keep.delivery || a.id === keep.delivery),
  }));
}

async function mutateBook(actor: Actor, partyId: string, fn: (book: PartyAddress[], party: FirebaseFirestore.DocumentData) => { book: PartyAddress[]; summary: string; action: string; id: string }) {
  requirePermission(actor, "parties.manage");
  const r = ref(actor.organizationId, COL.parties, partyId);
  return adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(r);
    if (!snap.exists) throw new NotFoundError("Party");
    const party = snap.data()!;
    const out = fn(addressesOf(party.addresses), party);
    tx.update(r, { addresses: out.book, updatedAt: nowTs() });
    touch(tx, actor.organizationId, COL.parties);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: out.action, entityType: "party", entityId: partyId, summary: `${out.summary} – ${party.code} ${party.name}`, metadata: { addressId: out.id } });
    return { id: out.id };
  });
}

/** Add (addressId null) or edit an address of a client's book. */
export async function savePartyAddress(actor: Actor, partyId: string, addressId: string | null, input: unknown) {
  const data = parseInput(partyAddressSchema, input);
  return mutateBook(actor, partyId, (book, party) => {
    if (!party.isClient) throw new ValidationError("Addresses are kept for clients. Mark this party as a client first.");
    let id = addressId;
    if (id) {
      const i = book.findIndex((a) => a.id === id);
      if (i < 0) throw new NotFoundError("Address");
      book[i] = { ...book[i]!, ...data };
    } else {
      if (book.length >= MAX_ADDRESSES) throw new ValidationError(`A client can hold up to ${MAX_ADDRESSES} addresses. Make unused ones inactive and edit them instead.`);
      if (book.some((a) => a.status === "ACTIVE" && a.label.toLowerCase() === data.label.toLowerCase())) throw new ValidationError(`An active address is already labelled "${data.label}".`, { label: "Already used." });
      id = newId();
      book.push({ ...data, id, status: "ACTIVE" });
    }
    const out = normaliseDefaults(book, { billing: data.isDefaultBilling ? id : undefined, delivery: data.isDefaultDelivery ? id : undefined });
    return { book: out, id, action: addressId ? "party.address_updated" : "party.address_added", summary: `${addressId ? "Updated" : "Added"} ${ADDRESS_KIND_LABEL[data.kind].toLowerCase()} address "${data.label}"` };
  });
}

/** Make an address inactive (it stays on documents that already use it) or active again. */
export async function setPartyAddressStatus(actor: Actor, partyId: string, addressId: string, status: "ACTIVE" | "INACTIVE") {
  return mutateBook(actor, partyId, (book) => {
    const a = book.find((x) => x.id === addressId);
    if (!a) throw new NotFoundError("Address");
    a.status = status;
    if (status === "INACTIVE") {
      a.isDefaultBilling = false;
      a.isDefaultDelivery = false;
    }
    return { book: normaliseDefaults(book, {}), id: addressId, action: status === "ACTIVE" ? "party.address_activated" : "party.address_deactivated", summary: `${status === "ACTIVE" ? "Re-activated" : "Deactivated"} address "${a.label}"` };
  });
}
