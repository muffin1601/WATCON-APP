"use client";

import { FileSpreadsheet } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { FormDialog } from "@/components/shared/dialogs";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { callAction } from "@/lib/call-action";
import { uploadAttachmentFile } from "@/lib/upload-client";
import { parseTsv } from "@/lib/tsv";
import { importItemsAction } from "@/modules/inventory/actions";

const COLUMNS = ["Item name", "Category", "Unit", "Description / specs", "HSN", "GST %", "Brands (Pentair / Wibi)", "Photo files (optional, a.png; b.png)"];
const BATCH = 10;

type Row = { name: string; category: string; unit: string; description: string; hsnCode: string; gstRate: string; brands: string[]; photos: string[] };

/** Excel rows → item rows. Brands are split on "/" or ","; a heading row is ignored. */
export function parseItemRows(text: string): { rows: Row[]; problems: string[] } {
  const rows: Row[] = [];
  const problems: string[] = [];
  parseTsv(text).forEach((c, i) => {
    const [name = "", category = "", unit = "", description = "", hsnCode = "", gstRate = "", brandText = "", photoText = ""] = c;
    if (i === 0 && /^item/i.test(name) && /^unit$/i.test(unit)) return;
    const brands = [...new Set(brandText.split(/[/,]/).map((b) => b.trim()).filter(Boolean))];
    if (name.length < 2) return void problems.push(`Row ${i + 1}: no item name`);
    if (!unit) return void problems.push(`Row ${i + 1} (${name}): no unit`);
    if (!brands.length) return void problems.push(`Row ${i + 1} (${name}): no brand`);
    const photos = [...new Set(photoText.split(/[;,]/).map((p) => p.trim()).filter(Boolean))];
    rows.push({ name, category, unit, description: description.slice(0, 1000), hsnCode, gstRate, brands, photos });
  });
  return { rows, problems };
}

/** Items page: paste the item list from Excel and create items, brands and links in one go. */
export function ImportItemsButton() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [progress, setProgress] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const parsed = useMemo(() => (text.trim() ? parseItemRows(text) : null), [text]);
  const fileMap = useMemo(() => new Map(files.map((f) => [f.name.toLowerCase(), f])), [files]);
  const wanted = parsed?.rows.flatMap((r) => r.photos) ?? [];
  const missing = files.length ? wanted.filter((p) => !fileMap.has(p.toLowerCase())) : [];

  async function run(close: () => void) {
    if (!parsed?.rows.length) return;
    const total = { itemsCreated: 0, itemsExisting: 0, brandsCreated: 0, linksCreated: 0, errors: [] as string[], photos: 0, photosSkipped: 0 };
    for (let i = 0; i < parsed.rows.length; i += BATCH) {
      setProgress(`Importing ${Math.min(i + BATCH, parsed.rows.length)} of ${parsed.rows.length}…`);
      const batch = parsed.rows.slice(i, i + BATCH);
      const res = await callAction(importItemsAction, batch.map(({ photos, ...r }) => ({ ...r, wantsPhotos: photos.some((p) => fileMap.has(p.toLowerCase())) })));
      if (!res.ok) {
        setProgress(null);
        toast.error(`Stopped at row ${i + 1}: ${res.error} Rows before it are saved — paste again to continue (existing items are skipped).`);
        router.refresh();
        return;
      }
      const d = res.data!;
      total.itemsCreated += d.itemsCreated;
      total.itemsExisting += d.itemsExisting;
      total.brandsCreated += d.brandsCreated;
      total.linksCreated += d.linksCreated;
      total.errors.push(...d.errors);
      // Photos: uploaded to each item as product images, unless the item already has some (repeat import).
      for (const it of d.items) {
        const row = batch.find((r) => r.name === it.name);
        const pics = (row?.photos ?? []).map((p) => fileMap.get(p.toLowerCase())).filter((f): f is File => !!f);
        if (!pics.length) continue;
        if (it.hasPhotos) {
          total.photosSkipped += pics.length;
          continue;
        }
        for (const f of pics) {
          setProgress(`Uploading photos for ${it.name}…`);
          const up = await uploadAttachmentFile(f, { entityType: "item", entityId: it.id, category: "PRODUCT_IMAGE", description: null, replacesId: null, latitude: null, longitude: null, accuracyM: null, capturedAt: null });
          if (up.ok) total.photos++;
          else total.errors.push(`${it.name} photo ${f.name}: ${up.error}`);
        }
      }
    }
    setProgress(null);
    router.refresh();
    const msg = `${total.itemsCreated} items added, ${total.itemsExisting} already existed, ${total.brandsCreated} new brands, ${total.linksCreated} brand links, ${total.photos} photos uploaded${total.photosSkipped ? ` (${total.photosSkipped} skipped: item already has photos)` : ""}.`;
    if (total.errors.length) toast.warning(`${msg} Not imported: ${total.errors.slice(0, 5).join("; ")}${total.errors.length > 5 ? " …" : ""}`, { duration: 15000 });
    else toast.success(msg);
    setText("");
    setFiles([]);
    close();
  }

  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}><FileSpreadsheet /> Import from Excel</Button>
      <FormDialog open={open} onOpenChange={(o) => !progress && setOpen(o)} wide title="Import items from Excel" description="Paste rows copied from Excel (Ctrl+C / Ctrl+V), or choose a CSV file. Columns in this order:">
        {(close) => (
          <div className="space-y-3 text-sm">
            <div className="flex flex-wrap gap-1">{COLUMNS.map((c) => <span key={c} className="rounded-md border bg-muted/40 px-2 py-0.5 text-xs">{c}</span>)}</div>
            <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
              <li>Write all brands of an item in one cell, e.g. <b>Pentair / Wibi</b> — every one is linked to the item. Missing brands are created.</li>
              <li>An item that already exists (same name) is not changed; only missing brands are linked. Safe to import the same list twice.</li>
              <li>HSN and GST % can be left empty and filled in later.</li>
              <li>Photos: write the picture file names in the last column, then choose those files below. They are added to the item as product images (skipped if the item already has images).</li>
            </ul>
            <Textarea aria-label="Pasted item rows" rows={8} className="font-mono text-xs" value={text} disabled={!!progress} onChange={(e) => setText(e.target.value)} placeholder={"Pump 3 HP 20.75 m3/hr\tPumps\tNos\t3 HP single stage centrifugal pump…\t\t\tPentair / Wibi"} />
            <label className="block space-y-1 text-xs text-muted-foreground">
              Or choose a CSV file (same columns, first row may be headings)
              <input type="file" accept=".csv,.tsv,.txt,text/csv" disabled={!!progress} className="block w-full text-xs text-foreground file:mr-2 file:rounded-md file:border file:bg-muted file:px-2 file:py-1" onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) setText(await f.text()); }} />
            </label>
            <label className="block space-y-1 text-xs text-muted-foreground">
              Photos (optional) — select all the picture files at once
              <input type="file" multiple accept="image/jpeg,image/png,image/webp" disabled={!!progress} className="block w-full text-xs text-foreground file:mr-2 file:rounded-md file:border file:bg-muted file:px-2 file:py-1" onChange={(e) => setFiles([...(e.target.files ?? [])])} />
            </label>
            {parsed && (
              <div className="space-y-1 rounded-md border bg-muted/30 p-2 text-xs">
                <p><b>{parsed.rows.length}</b> items · {new Set(parsed.rows.flatMap((r) => r.brands.map((b) => b.toLowerCase()))).size} brands{wanted.length > 0 && ` · ${wanted.length} photos named (${files.length ? `${wanted.length - missing.length} found in the chosen files` : "choose the files"})`}{parsed.problems.length > 0 && ` · ${parsed.problems.length} rows with problems`}</p>
                {missing.length > 0 && <p className="text-amber-700 dark:text-amber-300">Not among the chosen files: {missing.slice(0, 8).join(", ")}{missing.length > 8 ? " …" : ""}</p>}
                {parsed.problems.length > 0 && <p className="text-amber-700 dark:text-amber-300">{parsed.problems.slice(0, 8).join("; ")}{parsed.problems.length > 8 ? " …" : ""}</p>}
              </div>
            )}
            {progress && <p className="text-xs font-medium">{progress}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" disabled={!!progress} onClick={close}>Cancel</Button>
              <Button type="button" disabled={!parsed?.rows.length || !!progress} onClick={() => run(close)}>Import {parsed?.rows.length ?? 0} items</Button>
            </div>
          </div>
        )}
      </FormDialog>
    </>
  );
}
