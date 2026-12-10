"use client";

import { Loader2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { toast } from "sonner";
import type { ItemBrandOpt } from "@/components/commercial/lines-editor";
import { SingleSelect } from "@/components/forms/combobox";
import { Field } from "@/components/forms/field";
import { FormDialog } from "@/components/shared/dialogs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { callAction } from "@/lib/call-action";
import { brandChoicesAction, quickAddItemBrandAction } from "@/modules/inventory/actions";
import { ITEM_UNITS } from "@/modules/inventory/validation";

const NEW_BRAND = "__new_brand__";

/**
 * Add an item – brand without leaving the order. Typing the name of an item that already exists adds the brand
 * to that item; otherwise a new item is created. The brand is picked or typed (a new brand is created on save).
 */
export function QuickAddItemDialog({ open, onOpenChange, initialName, options, onAdded }: { open: boolean; onOpenChange: (o: boolean) => void; initialName: string; options: ItemBrandOpt[]; onAdded: (opt: ItemBrandOpt) => void }) {
  return (
    <FormDialog open={open} onOpenChange={onOpenChange} title="Add item" description="Creates the item (or adds a brand to an existing item) and selects it on this line.">
      {(close) => <QuickAddForm key={initialName} initialName={initialName} options={options} onDone={close} onAdded={onAdded} />}
    </FormDialog>
  );
}

function QuickAddForm({ initialName, options, onDone, onAdded }: { initialName: string; options: ItemBrandOpt[]; onDone: () => void; onAdded: (opt: ItemBrandOpt) => void }) {
  const listId = useId();
  // Text typed in the search usually looks like "Cement OPC 53" or "Cement — UltraTech": take the part before a dash as the item.
  const [name, setName] = useState(() => initialName.split(/\s+[—–-]\s+/)[0]!.trim());
  const [unit, setUnit] = useState("Nos");
  const [brands, setBrands] = useState<{ id: string; name: string }[] | null>(null);
  const [brandId, setBrandId] = useState<string | null>(null);
  const [newBrand, setNewBrand] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    let live = true;
    callAction(brandChoicesAction).then((r) => {
      if (!live) return;
      if (r.ok) setBrands(r.data);
      else toast.error(r.error);
    });
    return () => {
      live = false;
    };
  }, []);

  /** Same item name (case-insensitive) → reuse that item; its unit is fixed. */
  const existing = useMemo(() => {
    const n = name.trim().toLowerCase();
    return n ? options.find((o) => o.itemName.trim().toLowerCase() === n) : undefined;
  }, [name, options]);
  const linkedBrands = useMemo(() => new Set(existing ? options.filter((o) => o.itemId === existing.itemId).map((o) => o.brandName.toLowerCase()) : []), [existing, options]);

  const brandOpts = [
    ...(newBrand ? [{ value: NEW_BRAND, label: `${newBrand} (new brand)` }] : []),
    ...(brands ?? []).map((b) => ({ value: b.id, label: b.name, hint: linkedBrands.has(b.name.toLowerCase()) ? "Already on this item" : undefined, disabled: linkedBrands.has(b.name.toLowerCase()) })),
  ];

  async function save() {
    const errs: Record<string, string> = {};
    if (!existing && name.trim().length < 2) errs.itemName = "Enter the item name.";
    if (!existing && !unit.trim()) errs.unit = "Enter the unit.";
    if (!brandId) errs.brandId = "Pick or type the brand.";
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    const res = await callAction(quickAddItemBrandAction, {
      itemId: existing?.itemId ?? null,
      itemName: existing ? undefined : name.trim(),
      unit: existing ? undefined : unit.trim(),
      brandId: brandId === NEW_BRAND ? null : brandId,
      brandName: brandId === NEW_BRAND ? newBrand : undefined,
    });
    setBusy(false);
    if (!res.ok) {
      setErrors(res.fieldErrors ?? {});
      toast.error(res.error);
      return;
    }
    toast.success(`${res.data.itemName} — ${res.data.brandName} added`);
    onAdded(res.data);
    onDone();
  }

  return (
    <div className="space-y-4">
      <Field id="qa-name" label="Item name" required error={errors.itemName ?? errors.name} help={existing ? `Existing item ${existing.itemCode} — the brand will be added to it.` : "A new item is created (code generated automatically)."}>
        <Input id="qa-name" autoFocus autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field id="qa-unit" label="Unit" required={!existing} error={errors.unit}>
        <Input id="qa-unit" list={`${listId}-units`} autoComplete="off" value={existing ? existing.unit : unit} disabled={!!existing} onChange={(e) => setUnit(e.target.value)} />
        <datalist id={`${listId}-units`}>
          {ITEM_UNITS.map((u) => (
            <option key={u} value={u} />
          ))}
        </datalist>
      </Field>
      <Field id="qa-brand" label="Brand" required error={errors.brandId ?? errors.brandName}>
        <SingleSelect
          id="qa-brand"
          options={brandOpts}
          value={brandId}
          onChange={setBrandId}
          placeholder={brands ? "Search or type a new brand" : "Loading brands…"}
          searchPlaceholder="Search or add a brand…"
          searchOnly
          allowClear={false}
          onCreate={(text) => {
            setNewBrand(text);
            setBrandId(NEW_BRAND);
          }}
          createLabel="New brand"
        />
      </Field>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="button" disabled={busy || !brands} onClick={save}>
          {busy && <Loader2 className="animate-spin" />} Add and select
        </Button>
      </div>
    </div>
  );
}
