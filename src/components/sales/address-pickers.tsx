"use client";

import { useState } from "react";
import { SingleSelect } from "@/components/forms/combobox";
import { Field } from "@/components/forms/field";
import { AddressForm } from "@/components/parties/party-addresses";
import { FormDialog } from "@/components/shared/dialogs";
import { Input } from "@/components/ui/input";
import { stateName } from "@/lib/gst";
import { BILL_TO_REGISTERED, SHIP_TO_MANUAL, addressLine, canBill, canDeliver, type AddressKind, type PartyAddress } from "@/modules/parties/addresses";

export type AddressClient = { id: string; name: string; gstin: string | null; stateCode: string | null; addresses?: PartyAddress[] };

const hint = (a: PartyAddress) => [a.gstin, a.city ?? (a.stateCode ? stateName(a.stateCode) : null)].filter(Boolean).join(" · ");

/**
 * Bill-to and ship-to pickers for a document form. Options are the client's active addresses; "+ New address" adds
 * one to the client's book and selects it. `keep` lists labels of addresses the document already uses that are no
 * longer active, so they still show.
 */
export function AddressPickers({
  client,
  billToAddressId,
  shipToAddressId,
  deliveryAddress,
  onChange,
  errors,
  keep = {},
  canAdd = true,
}: {
  client: AddressClient | undefined;
  billToAddressId: string | null;
  shipToAddressId: string | null;
  deliveryAddress: string;
  onChange: (p: { billToAddressId?: string; shipToAddressId?: string; deliveryAddress?: string }) => void;
  errors: Record<string, string>;
  keep?: Record<string, string>;
  canAdd?: boolean;
}) {
  const [added, setAdded] = useState<PartyAddress[]>([]);
  const [adding, setAdding] = useState<AddressKind | null>(null);
  const book = [...(client?.addresses ?? []), ...added.filter((a) => !client?.addresses?.some((x) => x.id === a.id))];
  const bills = book.filter((a) => a.status === "ACTIVE" && canBill(a));
  const ships = book.filter((a) => a.status === "ACTIVE" && canDeliver(a));
  const extra = (id: string | null, list: PartyAddress[]) => (id && keep[id] && !list.some((a) => a.id === id) ? [{ value: id, label: `${keep[id]} (inactive)` }] : []);

  const billOptions = [
    { value: BILL_TO_REGISTERED, label: "Registered address", hint: client?.gstin ?? "From the client profile" },
    ...bills.map((a) => ({ value: a.id, label: a.label, hint: hint(a) })),
    ...extra(billToAddressId, bills),
  ];
  const shipOptions = [...ships.map((a) => ({ value: a.id, label: a.label, hint: hint(a) })), ...extra(shipToAddressId, ships), { value: SHIP_TO_MANUAL, label: "Other address (type it)", hint: "e.g. the project site" }];
  const billAddr = book.find((a) => a.id === billToAddressId);
  const shipAddr = book.find((a) => a.id === shipToAddressId);
  const addLink = (kind: AddressKind) =>
    canAdd && client ? (
      <button type="button" className="mt-1 inline-block text-xs text-primary hover:underline" onClick={() => setAdding(kind)}>
        + New address
      </button>
    ) : null;

  return (
    <>
      <Field id="so-billto" label="Bill to" error={errors.billToAddressId} help={billAddr ? `${billAddr.name}, ${addressLine(billAddr)}` : client ? "The client's registered name, GSTIN and address." : "Pick the client first."}>
        <SingleSelect id="so-billto" options={billOptions} value={client ? billToAddressId : null} onChange={(x) => x && onChange({ billToAddressId: x })} allowClear={false} disabled={!client} placeholder="Select billing address" invalid={!!errors.billToAddressId} />
        {addLink("BILLING")}
      </Field>
      <Field id="so-shipto" label="Ship to" error={errors.shipToAddressId} help={shipAddr ? `${shipAddr.name}, ${addressLine(shipAddr)}` : undefined}>
        <SingleSelect id="so-shipto" options={shipOptions} value={client ? shipToAddressId : null} onChange={(x) => x && onChange({ shipToAddressId: x })} allowClear={false} disabled={!client} placeholder="Select delivery address" invalid={!!errors.shipToAddressId} />
        {addLink("DELIVERY")}
      </Field>
      {(shipToAddressId === SHIP_TO_MANUAL || !client) && (
        <Field id="so-addr" label="Delivery address" error={errors.deliveryAddress}>
          <Input id="so-addr" value={deliveryAddress} onChange={(e) => onChange({ deliveryAddress: e.target.value })} />
        </Field>
      )}
      {client && (
        <FormDialog wide open={adding !== null} onOpenChange={(o) => !o && setAdding(null)} title={`New address for ${client.name}`} description="Saved to the client's address book and selected here.">
          {(close) => (
            <AddressForm
              partyId={client.id}
              defaultKind={adding ?? "BOTH"}
              onDone={close}
              onSaved={(a) => {
                setAdded((s) => [...s, a]);
                onChange({ ...(canBill(a) && adding === "BILLING" ? { billToAddressId: a.id } : {}), ...(canDeliver(a) && adding === "DELIVERY" ? { shipToAddressId: a.id } : {}) });
              }}
            />
          )}
        </FormDialog>
      )}
    </>
  );
}
