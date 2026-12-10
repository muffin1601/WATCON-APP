"use client";

import { Loader2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Field } from "@/components/forms/field";
import { FormDialog } from "@/components/shared/dialogs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { callAction } from "@/lib/call-action";
import { createLocationAction } from "@/modules/inventory/location-actions";

export type NewWarehouse = { id: string; code: string; name: string; type: "WAREHOUSE"; projectId: null; status: "ACTIVE" };

/** Add a warehouse without leaving the current screen; it is selected straight away. */
export function QuickAddWarehouseDialog({ open, onOpenChange, initialName, onAdded }: { open: boolean; onOpenChange: (o: boolean) => void; initialName: string; onAdded: (w: NewWarehouse) => void }) {
  return (
    <FormDialog open={open} onOpenChange={onOpenChange} title="Add warehouse" description="Saved to your warehouses (Inventory → Warehouses) and selected here.">
      {(close) => <Form key={initialName} initialName={initialName} onDone={close} onAdded={onAdded} />}
    </FormDialog>
  );
}

function Form({ initialName, onDone, onAdded }: { initialName: string; onDone: () => void; onAdded: (w: NewWarehouse) => void }) {
  const [name, setName] = useState(initialName);
  const [address, setAddress] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  async function save() {
    if (name.trim().length < 2) return setErrors({ name: "Enter the warehouse name." });
    setBusy(true);
    const res = await callAction(createLocationAction, { name: name.trim(), type: "WAREHOUSE", projectId: null, address: address.trim() || null, status: "ACTIVE" });
    setBusy(false);
    if (!res.ok) {
      setErrors(res.fieldErrors ?? {});
      toast.error(res.error);
      return;
    }
    toast.success(`Warehouse ${name.trim()} added`);
    onAdded({ id: res.data.id, code: "", name: name.trim(), type: "WAREHOUSE", projectId: null, status: "ACTIVE" });
    onDone();
  }

  return (
    <div className="space-y-4">
      <Field id="qw-name" label="Warehouse name" required error={errors.name}>
        <Input id="qw-name" autoFocus autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field id="qw-addr" label="Address" error={errors.address} help="Printed on enquiries and purchase orders as the delivery address.">
        <Textarea id="qw-addr" rows={2} value={address} onChange={(e) => setAddress(e.target.value)} />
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
