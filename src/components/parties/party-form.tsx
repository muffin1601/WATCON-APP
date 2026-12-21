"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2, Plus, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import type { z } from "zod";
import { SingleSelect } from "@/components/forms/combobox";
import { Field, FormSection } from "@/components/forms/field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useUnsavedWarning } from "@/hooks/use-unsaved-warning";
import { toast } from "sonner";
import { callAction } from "@/lib/call-action";
import { applyActionResult } from "@/lib/forms";
import { GST_STATES, TDS_SECTIONS } from "@/lib/gst";
import { createPartyAction, updatePartyAction } from "@/modules/parties/actions";
import { partyAddressSchema, type AddressKind } from "@/modules/parties/addresses";
import { partyInputSchema, type PartyInput } from "@/modules/parties/validation";

type Output = z.output<typeof partyInputSchema>;

const stateOptions = Object.entries(GST_STATES).map(([value, name]) => ({ value, label: `${value} – ${name}` }));

type AddrRow = { key: number; label: string; name: string; address: string; city: string; stateCode: string | null; pincode: string; gstin: string; contactPerson: string; phone: string };
const blankRow = (key: number, label = ""): AddrRow => ({ key, label, name: "", address: "", city: "", stateCode: null, pincode: "", gstin: "", contactPerson: "", phone: "" });
const rowStarted = (r: AddrRow) => !!(r.name || r.address || r.city || r.pincode || r.gstin || r.stateCode || r.contactPerson || r.phone);

/** One billing or delivery address block on the Add client form. */
function AddressRowFields({ kind, row, errors, onChange, onRemove }: { kind: AddressKind; row: AddrRow; errors: Record<string, string>; onChange: (p: Partial<AddrRow>) => void; onRemove?: () => void }) {
  const billing = kind === "BILLING";
  const id = (f: string) => `${kind}-${row.key}-${f}`;
  return (
    <div className="space-y-3 rounded-lg border p-3 sm:col-span-2">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id={id("label")} label="Label" error={errors.label} help="How you will recognise it, e.g. Head Office, Noida Site.">
          <Input id={id("label")} autoComplete="off" value={row.label} onChange={(e) => onChange({ label: e.target.value })} />
        </Field>
        <Field id={id("name")} label={billing ? "Billing name" : "Consignee / site name"} error={errors.name} help={billing ? "As on the GST registration." : "Who receives the material."}>
          <Input id={id("name")} autoComplete="off" value={row.name} onChange={(e) => onChange({ name: e.target.value })} />
        </Field>
      </div>
      <Field id={id("address")} label="Address" error={errors.address}>
        <Textarea id={id("address")} rows={2} value={row.address} onChange={(e) => onChange({ address: e.target.value })} />
      </Field>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field id={id("city")} label="City" error={errors.city}>
          <Input id={id("city")} autoComplete="off" value={row.city} onChange={(e) => onChange({ city: e.target.value })} />
        </Field>
        <Field id={id("state")} label="State" error={errors.stateCode}>
          <SingleSelect id={id("state")} options={stateOptions} value={row.stateCode} onChange={(v) => onChange({ stateCode: v })} placeholder="Select state" searchPlaceholder="Search state or code…" invalid={!!errors.stateCode} />
        </Field>
        <Field id={id("pin")} label="PIN code" error={errors.pincode}>
          <Input id={id("pin")} inputMode="numeric" maxLength={6} autoComplete="off" value={row.pincode} onChange={(e) => onChange({ pincode: e.target.value })} />
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        {billing && (
          <Field id={id("gstin")} label="GSTIN" error={errors.gstin} help="Blank if unregistered.">
            <Input id={id("gstin")} className="uppercase" maxLength={15} autoComplete="off" value={row.gstin} onChange={(e) => onChange({ gstin: e.target.value })} />
          </Field>
        )}
        <Field id={id("contact")} label="Contact person" error={errors.contactPerson}>
          <Input id={id("contact")} autoComplete="off" value={row.contactPerson} onChange={(e) => onChange({ contactPerson: e.target.value })} />
        </Field>
        <Field id={id("phone")} label="Phone" error={errors.phone}>
          <Input id={id("phone")} type="tel" autoComplete="off" value={row.phone} onChange={(e) => onChange({ phone: e.target.value })} />
        </Field>
      </div>
      {onRemove && (
        <Button type="button" variant="ghost" size="sm" onClick={onRemove}>
          <X /> Remove this address
        </Button>
      )}
    </div>
  );
}

export function PartyForm({ partyId, code, defaults, returnTo }: { partyId?: string; code?: string; defaults?: Partial<PartyInput>; returnTo?: string }) {
  const router = useRouter();
  const form = useForm<PartyInput, unknown, Output>({
    resolver: zodResolver(partyInputSchema),
    defaultValues: {
      name: "",
      legalName: "",
      isClient: false,
      isSupplier: false,
      gstin: "",
      pan: "",
      stateCode: null,
      address: "",
      city: "",
      pincode: "",
      contactPerson: "",
      phone: "",
      email: "",
      whatsappNumber: "",
      paymentTermsDays: "",
      creditLimit: "",
      tdsSection: "",
      tdsRate: "",
      bankName: "",
      bankAccount: "",
      ifsc: "",
      notes: "",
      status: "ACTIVE",
      ...defaults,
    },
  });
  const { errors, isSubmitting, isDirty } = form.formState;
  const isClient = useWatch({ control: form.control, name: "isClient" });
  // Billing / delivery addresses are entered here only when adding; after that they are managed on the client page.
  const [billing, setBilling] = useState<AddrRow>(blankRow(0, "Billing address"));
  const [deliveries, setDeliveries] = useState<AddrRow[]>([blankRow(1, "Delivery address")]);
  const [nextKey, setNextKey] = useState(2);
  const [addrErrors, setAddrErrors] = useState<Record<number, Record<string, string>>>({});
  useUnsavedWarning((isDirty || rowStarted(billing) || deliveries.some(rowStarted)) && !isSubmitting);

  /** Started blocks → address-book entries (the first of each kind is the default). */
  function buildAddresses(values: Output) {
    const errs: Record<number, Record<string, string>> = {};
    const out: unknown[] = [];
    const rows: [AddrRow, AddressKind, boolean][] = [[billing, "BILLING", true], ...deliveries.map((d, i): [AddrRow, AddressKind, boolean] => [d, "DELIVERY", i === 0])];
    for (const [r, kind, isDefault] of rows) {
      if (!rowStarted(r)) continue;
      const fallbackName = kind === "BILLING" ? values.legalName || values.name : values.name;
      const input = {
        kind,
        label: r.label || (kind === "BILLING" ? "Billing address" : "Delivery address"),
        name: r.name || fallbackName,
        address: r.address,
        city: r.city,
        stateCode: r.stateCode,
        pincode: r.pincode,
        gstin: kind === "BILLING" ? r.gstin : null,
        contactPerson: r.contactPerson,
        phone: r.phone,
        isDefaultBilling: kind === "BILLING" && isDefault,
        isDefaultDelivery: kind === "DELIVERY" && isDefault,
      };
      const parsed = partyAddressSchema.safeParse(input);
      if (!parsed.success) errs[r.key] = Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0] ?? "form"), i.message]));
      else out.push(input);
    }
    setAddrErrors(errs);
    return Object.keys(errs).length ? null : out;
  }

  async function onSubmit(values: Output) {
    let payload: unknown = values;
    if (!partyId && values.isClient) {
      const addresses = buildAddresses(values);
      if (!addresses) {
        toast.error("Check the billing / delivery address details.");
        return;
      }
      payload = { ...values, addresses };
    }
    const res = partyId ? await callAction(updatePartyAction, partyId, values) : await callAction(createPartyAction, payload);
    if (!applyActionResult(res, form.setError, partyId ? "Party updated" : "Party created")) return;
    form.reset(form.getValues());
    router.push(returnTo ?? `/parties/${res.data.id}`);
  }

  const reg = (name: keyof PartyInput) => ({ id: name, "aria-invalid": !!errors[name], ...form.register(name) });

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4" noValidate>
      <FormSection title="Party" description="A party can be a client, a supplier, or both.">
        <Field id="name" label="Name" required error={errors.name?.message} className="sm:col-span-2">
          <Input autoComplete="off" {...reg("name")} />
        </Field>
        <Field id="legalName" label="Legal / registered name" error={errors.legalName?.message}>
          <Input autoComplete="off" {...reg("legalName")} />
        </Field>
        <Field id="code" label="Code" help={code ? undefined : "Generated when saved."}>
          <Input id="code" value={code ?? "Auto-generated"} disabled readOnly />
        </Field>
        <Field id="isClient" label="Type" required error={errors.isClient?.message} className="sm:col-span-2">
          <div className="flex flex-wrap gap-6 pt-1">
            <Controller control={form.control} name="isClient" render={({ field }) => <label className="flex items-center gap-2 text-sm"><Checkbox id="isClient" checked={!!field.value} onCheckedChange={(v) => field.onChange(v === true)} /> Client (we bill them)</label>} />
            <Controller control={form.control} name="isSupplier" render={({ field }) => <label className="flex items-center gap-2 text-sm"><Checkbox checked={!!field.value} onCheckedChange={(v) => field.onChange(v === true)} /> Supplier (we buy from them)</label>} />
          </div>
        </Field>
      </FormSection>

      <FormSection title="GST & tax" description="GSTIN is validated (format and check digit); state and PAN are derived from it when left blank.">
        <Field id="gstin" label="GSTIN" error={errors.gstin?.message} help="Leave blank for unregistered parties.">
          <Input autoComplete="off" className="uppercase" maxLength={15} {...reg("gstin")} />
        </Field>
        <Field id="pan" label="PAN" error={errors.pan?.message}>
          <Input autoComplete="off" className="uppercase" maxLength={10} {...reg("pan")} />
        </Field>
        <Field id="stateCode" label="State (place of supply)" error={errors.stateCode?.message} help="Decides CGST + SGST (same state) or IGST.">
          <Controller control={form.control} name="stateCode" render={({ field }) => <SingleSelect id="stateCode" options={stateOptions} value={field.value ?? null} onChange={field.onChange} placeholder="Select state" searchPlaceholder="Search state or code…" invalid={!!errors.stateCode} />} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field id="tdsSection" label="TDS section" error={errors.tdsSection?.message} help={`e.g. ${TDS_SECTIONS.slice(0, 3).join(", ")}`}>
            <Input autoComplete="off" className="uppercase" list="tds-sections" {...reg("tdsSection")} />
          </Field>
          <Field id="tdsRate" label="TDS rate %" error={errors.tdsRate?.message}>
            <Input inputMode="decimal" autoComplete="off" {...reg("tdsRate")} />
          </Field>
          <datalist id="tds-sections">{TDS_SECTIONS.map((s) => <option key={s} value={s} />)}</datalist>
        </div>
      </FormSection>

      <FormSection title="Contact">
        <Field id="contactPerson" label="Contact person" error={errors.contactPerson?.message}>
          <Input autoComplete="off" {...reg("contactPerson")} />
        </Field>
        <Field id="phone" label="Phone" error={errors.phone?.message}>
          <Input type="tel" autoComplete="off" {...reg("phone")} />
        </Field>
        <Field id="email" label="Email" error={errors.email?.message}>
          <Input type="email" autoComplete="off" {...reg("email")} />
        </Field>
        <Field id="whatsappNumber" label="WhatsApp" error={errors.whatsappNumber?.message}>
          <Input type="tel" autoComplete="off" {...reg("whatsappNumber")} />
        </Field>
        <Field id="address" label="Address" error={errors.address?.message} className="sm:col-span-2">
          <Textarea rows={2} {...reg("address")} />
        </Field>
        <Field id="city" label="City" error={errors.city?.message}>
          <Input autoComplete="off" {...reg("city")} />
        </Field>
        <Field id="pincode" label="PIN code" error={errors.pincode?.message}>
          <Input inputMode="numeric" maxLength={6} autoComplete="off" {...reg("pincode")} />
        </Field>
      </FormSection>

      {!partyId && isClient && (
        <>
          <FormSection title="Billing address" description="Where bills are raised. Leave blank to bill on the registered address above. The name and GSTIN here appear on the bill.">
            <AddressRowFields kind="BILLING" row={billing} errors={addrErrors[billing.key] ?? {}} onChange={(p) => setBilling((r) => ({ ...r, ...p }))} />
          </FormSection>
          <FormSection title="Delivery addresses" description="Sites or warehouses where material is delivered. They can be picked as the site address when creating a project, and as the delivery address on challans.">
            {deliveries.map((d) => (
              <AddressRowFields key={d.key} kind="DELIVERY" row={d} errors={addrErrors[d.key] ?? {}} onChange={(p) => setDeliveries((rows) => rows.map((r) => (r.key === d.key ? { ...r, ...p } : r)))} onRemove={deliveries.length > 1 ? () => setDeliveries((rows) => rows.filter((r) => r.key !== d.key)) : undefined} />
            ))}
            <div className="sm:col-span-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setDeliveries((rows) => [...rows, blankRow(nextKey, `Delivery address ${rows.length + 1}`)]);
                  setNextKey((k) => k + 1);
                }}
              >
                <Plus /> Add another delivery address
              </Button>
            </div>
          </FormSection>
        </>
      )}

      <FormSection title="Commercial & bank">
        <Field id="paymentTermsDays" label="Payment terms (days)" error={errors.paymentTermsDays?.message} help="Used to compute due dates on bills and invoices.">
          <Input inputMode="numeric" autoComplete="off" {...reg("paymentTermsDays")} />
        </Field>
        <Field id="creditLimit" label="Credit limit (₹)" error={errors.creditLimit?.message}>
          <Input inputMode="decimal" autoComplete="off" {...reg("creditLimit")} />
        </Field>
        <Field id="bankName" label="Bank" error={errors.bankName?.message}>
          <Input autoComplete="off" {...reg("bankName")} />
        </Field>
        <Field id="bankAccount" label="Account number" error={errors.bankAccount?.message}>
          <Input inputMode="numeric" autoComplete="off" {...reg("bankAccount")} />
        </Field>
        <Field id="ifsc" label="IFSC" error={errors.ifsc?.message}>
          <Input autoComplete="off" className="uppercase" maxLength={11} {...reg("ifsc")} />
        </Field>
        <Field id="status" label="Status">
          <Controller control={form.control} name="status" render={({ field }) => <label className="flex items-center gap-2 pt-2 text-sm"><Checkbox checked={field.value === "ACTIVE"} onCheckedChange={(v) => field.onChange(v === true ? "ACTIVE" : "INACTIVE")} /> Active</label>} />
        </Field>
        <Field id="notes" label="Notes" error={errors.notes?.message} className="sm:col-span-2">
          <Textarea rows={3} {...reg("notes")} />
        </Field>
      </FormSection>

      <div className="sticky bottom-0 z-10 -mx-4 flex justify-end gap-2 border-t bg-background/95 px-4 py-3 backdrop-blur sm:mx-0 sm:rounded-xl sm:border">
        <Button type="button" variant="outline" onClick={() => router.back()}>
          Cancel
        </Button>
        <Button type="submit" disabled={isSubmitting}>
          {isSubmitting && <Loader2 className="animate-spin" />}
          {partyId ? "Save changes" : "Create party"}
        </Button>
      </div>
    </form>
  );
}
