"use client";

import { Loader2, MapPin, Pencil, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { Section, ToneBadge } from "@/components/commercial/ui";
import { SingleSelect } from "@/components/forms/combobox";
import { Field } from "@/components/forms/field";
import { ConfirmDialog, FormDialog } from "@/components/shared/dialogs";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { callAction } from "@/lib/call-action";
import { GST_STATES, stateName } from "@/lib/gst";
import { ADDRESS_KINDS, ADDRESS_KIND_LABEL, partyAddressSchema, type AddressKind, type PartyAddress } from "@/modules/parties/addresses";
import { savePartyAddressAction, setPartyAddressStatusAction } from "@/modules/parties/actions";

const stateOptions = Object.entries(GST_STATES).map(([value, name]) => ({ value, label: `${value} – ${name}` }));

type Registered = { name: string; legalName: string | null; gstin: string | null; stateCode: string | null; address: string | null; city: string | null; pincode: string | null };

/** Client page: the registered address plus the billing / delivery address book. */
export function PartyAddresses({ partyId, registered, addresses, canManage }: { partyId: string; registered: Registered; addresses: PartyAddress[]; canManage: boolean }) {
  const router = useRouter();
  const [showInactive, setShowInactive] = useState(false);
  const active = addresses.filter((a) => a.status === "ACTIVE");
  const inactive = addresses.filter((a) => a.status === "INACTIVE");
  const hasDefaultBilling = active.some((a) => a.isDefaultBilling);
  const list = showInactive ? addresses : active;

  return (
    <Section
      title="Billing & delivery addresses"
      actions={
        canManage && (
          <FormDialog
            wide
            title="Add address"
            description="Billing addresses carry the name and GSTIN bills are raised on. Delivery addresses are where material goes."
            trigger={
              <Button size="sm" variant="outline">
                <Plus /> Add address
              </Button>
            }
          >
            {(close) => <AddressForm partyId={partyId} onDone={close} onSaved={() => router.refresh()} />}
          </FormDialog>
        )
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <AddressCard
          title="Registered address"
          badges={<>{!hasDefaultBilling && <ToneBadge tone="info">Default billing</ToneBadge>}</>}
          name={registered.legalName || registered.name}
          lines={[registered.address, [registered.city, registered.pincode].filter(Boolean).join(" – ")]}
          gstin={registered.gstin}
          stateCode={registered.stateCode}
          note={hasDefaultBilling ? "From the client profile. Another address is the default billing address." : "From the client profile (Edit to change). Used as the bill-to until you set a default billing address."}
        />
        {list.map((a) => (
          <AddressCard
            key={a.id}
            title={a.label}
            muted={a.status === "INACTIVE"}
            badges={
              <>
                <ToneBadge tone="neutral">{ADDRESS_KIND_LABEL[a.kind]}</ToneBadge>
                {a.isDefaultBilling && <ToneBadge tone="info">Default billing</ToneBadge>}
                {a.isDefaultDelivery && <ToneBadge tone="violet">Default delivery</ToneBadge>}
                {a.status === "INACTIVE" && <ToneBadge tone="neutral">Inactive</ToneBadge>}
              </>
            }
            name={a.name}
            lines={[a.address, [a.city, a.pincode].filter(Boolean).join(" – ")]}
            gstin={a.kind === "DELIVERY" ? undefined : a.gstin}
            stateCode={a.stateCode}
            contact={[a.contactPerson, a.phone].filter(Boolean).join(" · ") || null}
            actions={canManage && <AddressActions partyId={partyId} address={a} />}
          />
        ))}
      </div>
      {!active.length && <p className="mt-3 text-sm text-muted-foreground">No other addresses yet. Add the client&apos;s other GST registrations (billing) and their sites or warehouses (delivery).</p>}
      {inactive.length > 0 && (
        <button type="button" className="mt-3 text-xs text-primary hover:underline" onClick={() => setShowInactive((s) => !s)}>
          {showInactive ? "Hide inactive addresses" : `Show ${inactive.length} inactive address${inactive.length > 1 ? "es" : ""}`}
        </button>
      )}
    </Section>
  );
}

function AddressCard({ title, badges, name, lines, gstin, stateCode, contact, note, actions, muted }: { title: string; badges?: React.ReactNode; name: string; lines: (string | null | undefined)[]; gstin?: string | null; stateCode: string | null; contact?: string | null; note?: string; actions?: React.ReactNode; muted?: boolean }) {
  return (
    <div className={`flex flex-col gap-1.5 rounded-lg border p-3 text-sm ${muted ? "opacity-60" : ""}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-medium">
          <MapPin className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{title}</span>
        </div>
        {actions}
      </div>
      {badges && <div className="flex flex-wrap gap-1">{badges}</div>}
      <div className="font-medium">{name}</div>
      {lines.filter(Boolean).map((l, i) => (
        <div key={i} className="whitespace-pre-line text-muted-foreground">
          {l}
        </div>
      ))}
      <div className="text-xs text-muted-foreground">
        {gstin !== undefined && <span className="font-mono">{gstin ?? "Unregistered"}</span>}
        {gstin !== undefined && stateCode && " · "}
        {stateCode && `${stateName(stateCode)} (${stateCode})`}
      </div>
      {contact && <div className="text-xs text-muted-foreground">{contact}</div>}
      {note && <div className="text-xs text-muted-foreground">{note}</div>}
    </div>
  );
}

function AddressActions({ partyId, address }: { partyId: string; address: PartyAddress }) {
  const router = useRouter();
  async function setStatus(status: "ACTIVE" | "INACTIVE") {
    const res = await callAction(setPartyAddressStatusAction, partyId, address.id, status);
    if (!res.ok) {
      toast.error(res.error);
      return false;
    }
    toast.success(status === "ACTIVE" ? "Address re-activated" : "Address made inactive");
    router.refresh();
  }
  return (
    <div className="flex shrink-0 items-center gap-1">
      <FormDialog
        wide
        title={`Edit address – ${address.label}`}
        description="Changes apply to new documents only. Documents already made keep the address they were made with."
        trigger={
          <Button size="icon-sm" variant="ghost" aria-label={`Edit ${address.label}`}>
            <Pencil />
          </Button>
        }
      >
        {(close) => <AddressForm partyId={partyId} address={address} onDone={close} onSaved={() => router.refresh()} />}
      </FormDialog>
      {address.status === "ACTIVE" ? (
        <ConfirmDialog
          trigger={
            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs">
              Deactivate
            </Button>
          }
          title={`Make "${address.label}" inactive?`}
          description="It can no longer be chosen on new documents. Documents that already use it are not changed. You can re-activate it later."
          confirmLabel="Deactivate"
          onConfirm={() => setStatus("INACTIVE")}
        />
      ) : (
        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setStatus("ACTIVE")}>
          Re-activate
        </Button>
      )}
    </div>
  );
}

type FormState = { kind: AddressKind; label: string; name: string; address: string; city: string; stateCode: string | null; pincode: string; gstin: string; contactPerson: string; phone: string; isDefaultBilling: boolean; isDefaultDelivery: boolean };

/**
 * Add / edit one address. Also used inline from document forms ("+ New address"): `onSaved` receives the saved
 * address so the caller can select it at once.
 */
export function AddressForm({ partyId, address, defaultKind = "BOTH", onDone, onSaved }: { partyId: string; address?: PartyAddress; defaultKind?: AddressKind; onDone: () => void; onSaved: (a: PartyAddress) => void }) {
  const [v, setV] = useState<FormState>({
    kind: address?.kind ?? defaultKind,
    label: address?.label ?? "",
    name: address?.name ?? "",
    address: address?.address ?? "",
    city: address?.city ?? "",
    stateCode: address?.stateCode ?? null,
    pincode: address?.pincode ?? "",
    gstin: address?.gstin ?? "",
    contactPerson: address?.contactPerson ?? "",
    phone: address?.phone ?? "",
    isDefaultBilling: address?.isDefaultBilling ?? false,
    isDefaultDelivery: address?.isDefaultDelivery ?? false,
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<FormState>) => setV((s) => ({ ...s, ...p }));
  const billing = v.kind !== "DELIVERY";
  const delivery = v.kind !== "BILLING";

  async function save() {
    const input = { ...v, gstin: billing ? v.gstin : null, isDefaultBilling: billing && v.isDefaultBilling, isDefaultDelivery: delivery && v.isDefaultDelivery };
    const parsed = partyAddressSchema.safeParse(input);
    if (!parsed.success) {
      setErrors(Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0] ?? "form"), i.message])));
      return;
    }
    setBusy(true);
    const res = await callAction(savePartyAddressAction, partyId, address?.id ?? null, input);
    setBusy(false);
    if (!res.ok) {
      setErrors(res.fieldErrors ?? {});
      toast.error(res.error);
      return;
    }
    toast.success(address ? "Address updated" : "Address added");
    onSaved({ ...parsed.data, id: res.data.id, status: address?.status ?? "ACTIVE" });
    onDone();
  }

  return (
    <div className="space-y-4">
      <Field id="ad-kind" label="Used for" required error={errors.kind}>
        <div className="flex flex-wrap gap-2">
          {ADDRESS_KINDS.map((k) => (
            <Button key={k} type="button" size="sm" variant={v.kind === k ? "default" : "outline"} onClick={() => set({ kind: k })}>
              {ADDRESS_KIND_LABEL[k]}
            </Button>
          ))}
        </div>
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="ad-label" label="Label" required error={errors.label} help="How you will recognise it, e.g. Head Office, Noida Site.">
          <Input id="ad-label" autoComplete="off" value={v.label} onChange={(e) => set({ label: e.target.value })} />
        </Field>
        <Field id="ad-name" label={billing ? "Billing name" : "Consignee name"} required error={errors.name} help={billing ? "Exactly as on the GST registration." : "Who receives the material."}>
          <Input id="ad-name" autoComplete="off" value={v.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
      </div>
      <Field id="ad-address" label="Address" required error={errors.address}>
        <Textarea id="ad-address" rows={3} value={v.address} onChange={(e) => set({ address: e.target.value })} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-3">
        <Field id="ad-city" label="City" error={errors.city}>
          <Input id="ad-city" autoComplete="off" value={v.city} onChange={(e) => set({ city: e.target.value })} />
        </Field>
        <Field id="ad-pin" label="PIN code" error={errors.pincode}>
          <Input id="ad-pin" inputMode="numeric" maxLength={6} autoComplete="off" value={v.pincode} onChange={(e) => set({ pincode: e.target.value })} />
        </Field>
        <Field id="ad-state" label="State" required={billing} error={errors.stateCode}>
          <SingleSelect id="ad-state" options={stateOptions} value={v.stateCode} onChange={(x) => set({ stateCode: x })} placeholder="Select state" searchPlaceholder="Search state or code…" invalid={!!errors.stateCode} />
        </Field>
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        {billing && (
          <Field id="ad-gstin" label="GSTIN" error={errors.gstin} help="Blank if unregistered at this address.">
            <Input id="ad-gstin" className="uppercase" maxLength={15} autoComplete="off" value={v.gstin} onChange={(e) => set({ gstin: e.target.value })} />
          </Field>
        )}
        <Field id="ad-contact" label="Contact person" error={errors.contactPerson}>
          <Input id="ad-contact" autoComplete="off" value={v.contactPerson} onChange={(e) => set({ contactPerson: e.target.value })} />
        </Field>
        <Field id="ad-phone" label="Phone" error={errors.phone}>
          <Input id="ad-phone" type="tel" autoComplete="off" value={v.phone} onChange={(e) => set({ phone: e.target.value })} />
        </Field>
      </div>
      <div className="flex flex-wrap gap-6">
        {billing && (
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={v.isDefaultBilling} onCheckedChange={(c) => set({ isDefaultBilling: c === true })} /> Default billing address
          </label>
        )}
        {delivery && (
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={v.isDefaultDelivery} onCheckedChange={(c) => set({ isDefaultDelivery: c === true })} /> Default delivery address
          </label>
        )}
      </div>
      {(errors.isDefaultBilling || errors.isDefaultDelivery || errors.form) && <p className="text-sm text-destructive">{errors.isDefaultBilling ?? errors.isDefaultDelivery ?? errors.form}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="button" disabled={busy} onClick={save}>
          {busy && <Loader2 className="animate-spin" />} {address ? "Save address" : "Add address"}
        </Button>
      </div>
    </div>
  );
}
