"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Camera, ImageIcon, Loader2, Paperclip, Pencil, Plus, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import { MultiSelect } from "@/components/forms/combobox";
import { Field } from "@/components/forms/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { callAction } from "@/lib/call-action";
import { applyActionResult } from "@/lib/forms";
import { GST_RATES } from "@/lib/gst";
import { checkFileLocally, uploadAttachmentFile } from "@/lib/upload-client";
import { createBrandAction, createItemAction, linkBrandAction, updateItemAction } from "@/modules/inventory/actions";
import { ITEM_UNITS, itemInputSchema, type ItemInput } from "@/modules/inventory/validation";

type Output = z.output<typeof itemInputSchema>;

export type ItemDefaults = { id: string; code: string; name: string; category: string | null; unit: string; description: string | null; hsnCode?: string | null; gstRate?: string | null; status: "ACTIVE" | "INACTIVE" };
export type BrandChoice = { id: string; name: string; status: string };

const NO_GST = "none";
const IMAGE_ACCEPT = "image/jpeg,image/png,image/webp,image/heic,.heic";

/** One full page for an item: details, HSN / GST, brands and photos together. Brands and photos are added on create; on edit they are managed on the item page. */
export function ItemPageForm({ item, categories, brands: initialBrands = [], maxUploadMb = 10, canAdjust = false, today = "" }: { item?: ItemDefaults; categories: string[]; brands?: BrandChoice[]; maxUploadMb?: number; canAdjust?: boolean; today?: string }) {
  const router = useRouter();
  const listId = useId();
  const [extraBrands, setExtraBrands] = useState<BrandChoice[]>([]);
  const [brandIds, setBrandIds] = useState<string[]>([]);
  const [openingQty, setOpeningQty] = useState<Record<string, string>>({});
  const [openingDate, setOpeningDate] = useState(today);
  const [photos, setPhotos] = useState<File[]>([]);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const camRef = useRef<HTMLInputElement>(null);
  const brands = [...initialBrands, ...extraBrands];

  const form = useForm<ItemInput, unknown, Output>({
    resolver: zodResolver(itemInputSchema),
    defaultValues: {
      code: item?.code ?? "",
      name: item?.name ?? "",
      category: item?.category ?? "",
      unit: item?.unit ?? "Nos",
      description: item?.description ?? "",
      hsnCode: item?.hsnCode ?? "",
      gstRate: item?.gstRate ? String(Number(item.gstRate)) : "",
      status: item?.status ?? "ACTIVE",
    },
  });
  const { errors, isSubmitting } = form.formState;
  const unit = useWatch({ control: form.control, name: "unit" });

  function pickPhotos(list: FileList | null) {
    if (!list?.length) return;
    const isImage = (f: File) => f.type.startsWith("image/") || /\.heic$/i.test(f.name);
    const problem = (f: File) => (isImage(f) ? checkFileLocally(f, maxUploadMb * 1048576) : `${f.name}: only image files can be used as photos.`);
    const chosen = Array.from(list);
    setPhotoError(chosen.map(problem).find(Boolean) ?? null);
    setPhotos((cur) => [...cur, ...chosen.filter((f) => !problem(f))]);
  }

  async function createBrand(name: string) {
    const res = await callAction(createBrandAction, { name });
    if (!res.ok) {
      toast.error(res.error);
      return;
    }
    setExtraBrands((x) => [...x, { id: res.data.id, name, status: "ACTIVE" }]);
    setBrandIds((x) => [...x, res.data.id]);
    toast.success(`Brand "${name}" created`);
  }

  async function onSubmit(values: Output) {
    if (item) {
      const res = await callAction(updateItemAction, item.id, values);
      if (!applyActionResult(res, form.setError, "Item updated")) return;
      router.push(`/items/${item.id}`);
      router.refresh();
      return;
    }
    setStep("Creating item…");
    const res = await callAction(createItemAction, values);
    if (!applyActionResult(res, form.setError, "Item created")) {
      setStep(null);
      return;
    }
    const itemId = res.data.id;
    const problems: string[] = [];
    for (const [i, brandId] of brandIds.entries()) {
      setStep(`Adding brands (${i + 1}/${brandIds.length})…`);
      const link = await callAction(linkBrandAction, { itemId, brandId, openingQty: canAdjust ? (openingQty[brandId] ?? "") : "", openingDate: openingDate || today });
      if (!link.ok) problems.push(`Brand "${brands.find((b) => b.id === brandId)?.name ?? ""}": ${link.error}`);
    }
    for (const [i, f] of photos.entries()) {
      setStep(`Uploading photos (${i + 1}/${photos.length})…`);
      const up = await uploadAttachmentFile(f, { entityType: "item", entityId: itemId, category: "PRODUCT_IMAGE", description: null, replacesId: null, latitude: null, longitude: null, accuracyM: null, capturedAt: new Date(f.lastModified).toISOString() });
      if (!up.ok) problems.push(`${f.name}: ${up.error}`);
    }
    setStep(null);
    if (problems.length) toast.warning(`Item created, but some parts need attention: ${problems.join(" · ")}`);
    router.push(`/items/${itemId}`);
    router.refresh();
  }

  const busy = isSubmitting || step !== null;

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="max-w-4xl space-y-6" noValidate>
      <section className="space-y-4 rounded-xl border bg-card p-5" aria-labelledby="item-details">
        <h2 id="item-details" className="text-sm font-semibold">
          Item details
        </h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="item-code" label="Item code" error={errors.code?.message} help={item ? undefined : "Leave blank to generate one (ITM-0001)."}>
            <Input id="item-code" className="font-mono uppercase" autoComplete="off" aria-invalid={!!errors.code} {...form.register("code")} />
          </Field>
          <Field id="item-unit" label="Unit" required error={errors.unit?.message}>
            <Input id="item-unit" list={`${listId}-units`} autoComplete="off" aria-invalid={!!errors.unit} {...form.register("unit")} />
            <datalist id={`${listId}-units`}>
              {ITEM_UNITS.map((u) => (
                <option key={u} value={u} />
              ))}
            </datalist>
          </Field>
        </div>
        <Field id="item-name" label="Item name" required error={errors.name?.message}>
          <Input id="item-name" autoComplete="off" aria-invalid={!!errors.name} {...form.register("name")} />
        </Field>
        <Field id="item-category" label="Category" error={errors.category?.message} help="Pick an existing category or type a new one.">
          <Input id="item-category" list={`${listId}-cats`} autoComplete="off" aria-invalid={!!errors.category} {...form.register("category")} />
          <datalist id={`${listId}-cats`}>
            {categories.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </Field>
        <Field id="item-description" label="Description" error={errors.description?.message}>
          <Textarea id="item-description" rows={3} {...form.register("description")} />
        </Field>
        <Field id="item-status" label="Status" error={errors.status?.message} help="Inactive items keep their stock history but cannot receive new movements.">
          <Controller
            control={form.control}
            name="status"
            render={({ field }) => (
              <Select value={field.value} onValueChange={field.onChange}>
                <SelectTrigger id="item-status" className="w-full sm:w-64">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ACTIVE">Active</SelectItem>
                  <SelectItem value="INACTIVE">Inactive</SelectItem>
                </SelectContent>
              </Select>
            )}
          />
        </Field>
      </section>

      <section className="space-y-4 rounded-xl border bg-card p-5" aria-labelledby="item-tax">
        <h2 id="item-tax" className="text-sm font-semibold">
          Tax
        </h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="item-hsn" label="HSN / SAC code" error={errors.hsnCode?.message} help="Pre-filled on quotations, orders and bills.">
            <Input id="item-hsn" className="font-mono" autoComplete="off" aria-invalid={!!errors.hsnCode} {...form.register("hsnCode")} />
          </Field>
          <Field id="item-gst" label="GST rate" error={errors.gstRate?.message} help="Default rate for this item on order lines.">
            <Controller
              control={form.control}
              name="gstRate"
              render={({ field }) => (
                <Select value={field.value ? String(field.value) : NO_GST} onValueChange={(v) => field.onChange(v === NO_GST ? "" : v)}>
                  <SelectTrigger id="item-gst" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NO_GST}>Not set</SelectItem>
                    {GST_RATES.map((g) => (
                      <SelectItem key={g} value={g}>
                        {g}%
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            />
          </Field>
        </div>
      </section>

      {!item && (
        <>
          <section className="space-y-3 rounded-xl border bg-card p-5" aria-labelledby="item-brands">
            <h2 id="item-brands" className="text-sm font-semibold">
              Brands
            </h2>
            <p className="text-xs text-muted-foreground">Each brand keeps its own stock balance for this item. Search to pick one, or type a new brand name to add it.</p>
            <MultiSelect
              id="item-brand-select"
              options={brands.map((b) => ({ value: b.id, label: b.name, hint: b.status === "INACTIVE" ? "Inactive" : undefined, disabled: b.status === "INACTIVE" }))}
              value={brandIds}
              onChange={setBrandIds}
              placeholder="Select brands"
              searchPlaceholder="Search or add a brand…"
              onCreate={createBrand}
              createLabel="Add brand"
              disabled={busy}
            />
            {canAdjust && brandIds.length > 0 && (
              <div className="space-y-2 rounded-lg border bg-muted/20 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-medium">Opening stock <span className="font-normal text-muted-foreground">(optional)</span></p>
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    Opening date
                    <Input type="date" max={today} value={openingDate} onChange={(e) => setOpeningDate(e.target.value)} disabled={busy} className="h-8 w-40" />
                  </label>
                </div>
                <ul className="space-y-2">
                  {brandIds.map((id) => (
                    <li key={id} className="flex items-center gap-3">
                      <span className="min-w-0 flex-1 truncate text-sm">{brands.find((b) => b.id === id)?.name}</span>
                      <Input
                        inputMode="decimal"
                        autoComplete="off"
                        placeholder="0"
                        aria-label={`Opening stock for ${brands.find((b) => b.id === id)?.name}`}
                        value={openingQty[id] ?? ""}
                        onChange={(e) => setOpeningQty((q) => ({ ...q, [id]: e.target.value }))}
                        disabled={busy}
                        className="h-8 w-32 text-right tabular-nums"
                      />
                      <span className="w-10 text-xs text-muted-foreground">{unit}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          <section className="space-y-3 rounded-xl border bg-card p-5" aria-labelledby="item-photos">
            <h2 id="item-photos" className="text-sm font-semibold">
              Photos
            </h2>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => fileRef.current?.click()}>
                <Paperclip /> Choose photos
              </Button>
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => camRef.current?.click()}>
                <Camera /> Take photo
              </Button>
              <input ref={fileRef} type="file" accept={IMAGE_ACCEPT} multiple className="sr-only" aria-label="Choose photos" onChange={(e) => { pickPhotos(e.target.files); e.target.value = ""; }} />
              <input ref={camRef} type="file" accept="image/*" capture="environment" className="sr-only" aria-label="Take photo" onChange={(e) => { pickPhotos(e.target.files); e.target.value = ""; }} />
            </div>
            <p className="text-xs text-muted-foreground">JPEG, PNG, WebP or HEIC · max {maxUploadMb} MB each. Stored privately with the item.</p>
            {photoError && (
              <p role="alert" className="text-xs text-destructive">
                {photoError}
              </p>
            )}
            {photos.length > 0 && (
              <ul className="flex flex-wrap gap-3">
                {photos.map((f, i) => (
                  <li key={`${f.name}:${f.size}:${f.lastModified}:${i}`} className="relative">
                    {f.type.startsWith("image/") && f.type !== "image/heic" ? (
                      // eslint-disable-next-line @next/next/no-img-element -- local blob preview
                      <img src={URL.createObjectURL(f)} alt={f.name} className="size-24 rounded-lg border bg-white object-contain" />
                    ) : (
                      <span className="flex size-24 flex-col items-center justify-center gap-1 rounded-lg border bg-muted/50 p-1 text-center text-[10px] text-muted-foreground">
                        <ImageIcon className="size-5" />
                        <span className="line-clamp-2 break-all">{f.name}</span>
                      </span>
                    )}
                    <button type="button" disabled={busy} aria-label={`Remove ${f.name}`} onClick={() => setPhotos((cur) => cur.filter((_, j) => j !== i))} className="absolute -top-2 -right-2 rounded-full border bg-background p-0.5 shadow-sm hover:bg-muted">
                      <X className="size-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}

      <div className="flex items-center justify-end gap-2">
        {step && <span className="mr-auto text-sm text-muted-foreground">{step}</span>}
        <Button type="button" variant="outline" asChild disabled={busy}>
          <Link href={item ? `/items/${item.id}` : "/items"}>Cancel</Link>
        </Button>
        <Button type="submit" disabled={busy}>
          {busy && <Loader2 className="animate-spin" />}
          {item ? "Save changes" : "Create item"}
        </Button>
      </div>
    </form>
  );
}

export function AddItemButton() {
  return (
    <Button asChild>
      <Link href="/items/new">
        <Plus /> Add item
      </Link>
    </Button>
  );
}

export function EditItemButton({ item }: { item: Pick<ItemDefaults, "id"> }) {
  return (
    <Button asChild variant="outline" size="sm">
      <Link href={`/items/${item.id}/edit`}>
        <Pencil /> Edit
      </Link>
    </Button>
  );
}
