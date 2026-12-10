"use client";

import { Loader2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Field } from "@/components/forms/field";
import { FormDialog } from "@/components/shared/dialogs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { callAction } from "@/lib/call-action";
import { createPartyAction } from "@/modules/parties/actions";

export type NewSupplier = { id: string; name: string; code: string };

/**
 * Add a supplier without leaving the current screen. Only the name is required; contact details let the enquiry
 * be shared by WhatsApp / email straight away. The full profile (address, bank, TDS…) can be completed later
 * under Suppliers.
 */
export function QuickAddSupplierDialog({ open, onOpenChange, initialName, onAdded }: { open: boolean; onOpenChange: (o: boolean) => void; initialName: string; onAdded: (s: NewSupplier) => void }) {
  return (
    <FormDialog open={open} onOpenChange={onOpenChange} title="Add supplier" description="Saved to your supplier list and selected here. Complete the rest of the profile later under Suppliers.">
      {(close) => <Form key={initialName} initialName={initialName} onDone={close} onAdded={onAdded} />}
    </FormDialog>
  );
}

function Form({ initialName, onDone, onAdded }: { initialName: string; onDone: () => void; onAdded: (s: NewSupplier) => void }) {
  const [v, setV] = useState({ name: initialName, contactPerson: "", phone: "", email: "", gstin: "", city: "" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<typeof v>) => setV((s) => ({ ...s, ...p }));

  async function save() {
    if (v.name.trim().length < 2) return setErrors({ name: "Enter the supplier name." });
    setBusy(true);
    const res = await callAction(createPartyAction, { name: v.name.trim(), isSupplier: true, contactPerson: v.contactPerson || null, phone: v.phone || null, whatsappNumber: v.phone || null, email: v.email || null, gstin: v.gstin || null, city: v.city || null });
    setBusy(false);
    if (!res.ok) {
      setErrors(res.fieldErrors ?? {});
      toast.error(res.error);
      return;
    }
    toast.success(`Supplier ${v.name.trim()} added`);
    onAdded({ id: res.data.id, name: v.name.trim(), code: "" });
    onDone();
  }

  return (
    <div className="space-y-4">
      <Field id="qs-name" label="Supplier name" required error={errors.name}>
        <Input id="qs-name" autoFocus autoComplete="off" value={v.name} onChange={(e) => set({ name: e.target.value })} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="qs-contact" label="Contact person" error={errors.contactPerson}>
          <Input id="qs-contact" autoComplete="off" value={v.contactPerson} onChange={(e) => set({ contactPerson: e.target.value })} />
        </Field>
        <Field id="qs-phone" label="Mobile / WhatsApp" error={errors.phone ?? errors.whatsappNumber}>
          <Input id="qs-phone" inputMode="tel" autoComplete="off" value={v.phone} onChange={(e) => set({ phone: e.target.value })} />
        </Field>
        <Field id="qs-email" label="Email" error={errors.email}>
          <Input id="qs-email" type="email" autoComplete="off" value={v.email} onChange={(e) => set({ email: e.target.value })} />
        </Field>
        <Field id="qs-city" label="City" error={errors.city}>
          <Input id="qs-city" autoComplete="off" value={v.city} onChange={(e) => set({ city: e.target.value })} />
        </Field>
      </div>
      <Field id="qs-gstin" label="GSTIN" error={errors.gstin} help="Optional — can be added later.">
        <Input id="qs-gstin" className="uppercase" autoComplete="off" value={v.gstin} onChange={(e) => set({ gstin: e.target.value })} />
      </Field>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="button" disabled={busy} onClick={save}>
          {busy && <Loader2 className="animate-spin" />} Add and select
        </Button>
      </div>
    </div>
  );
}
