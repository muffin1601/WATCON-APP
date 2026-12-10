"use client";

import { FilePen, Loader2, Pencil } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { Field } from "@/components/forms/field";
import { FormDialog } from "@/components/shared/dialogs";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { callAction } from "@/lib/call-action";
import { poActionAction } from "@/modules/procurement/actions";

/**
 * Edit a purchase order from another page (e.g. its rate enquiry): a draft opens the edit form; a finalized PO is
 * amended first (with a reason, same as on the PO page) and then opened for editing. Without the right to amend,
 * it links to the PO, where a change can be requested.
 */
export function PoEditButton({ id, version, canEdit, canAmend }: { id: string; version: number; canEdit: boolean; canAmend: boolean }) {
  if (canEdit)
    return (
      <Button asChild size="sm" variant="outline">
        <Link href={`/purchase-orders/${id}/edit`}>
          <Pencil /> Edit PO
        </Link>
      </Button>
    );
  if (canAmend)
    return (
      <FormDialog
        title="Amend this purchase order?"
        description="The current version is saved to the revision history; edit the PO and finalize it again. Received and billed quantities are kept."
        trigger={
          <Button size="sm" variant="outline">
            <FilePen /> Amend PO
          </Button>
        }
      >
        {(close) => <AmendForm id={id} version={version} onDone={close} />}
      </FormDialog>
    );
  return (
    <Button asChild size="sm" variant="ghost">
      <Link href={`/purchase-orders/${id}`}>Open PO to request a change</Link>
    </Button>
  );
}

function AmendForm({ id, version, onDone }: { id: string; version: number; onDone: () => void }) {
  const router = useRouter();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  async function amend() {
    if (note.trim().length < 3) return toast.error("Enter the reason for the amendment.");
    setBusy(true);
    const res = await callAction(poActionAction, id, "amend", { version, note: note.trim() });
    setBusy(false);
    if (!res.ok) return toast.error(res.error);
    toast.success("Amendment opened — edit and finalize again.");
    onDone();
    router.push(`/purchase-orders/${id}/edit`);
  }
  return (
    <div className="space-y-4">
      <Field id="po-amend-note" label="Reason for amendment" required>
        <Textarea id="po-amend-note" rows={2} autoFocus value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="button" disabled={busy} onClick={amend}>
          {busy && <Loader2 className="animate-spin" />} Amend and edit
        </Button>
      </div>
    </div>
  );
}
