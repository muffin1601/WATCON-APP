"use server";

import { runAction } from "@/lib/actions";
import { acceptRaBill } from "./quick-bill";
import { recordClientCreditNote } from "./credit-note-record";
import { cancelInvoiceRecord, linkLegacyInvoiceToRecord, recordInvoiceRecord } from "./invoice-record";

const P = ["/invoice-records", "/client-invoices", "/sales-orders", "/running-bills", "/projects", "/payments", "/accounts", "/dashboard"];

async function fileOf(form?: FormData | null) {
  const file = form?.get("file");
  return file instanceof File && file.size > 0 ? { fileName: file.name, bytes: new Uint8Array(await file.arrayBuffer()) } : null;
}

/** Record invoice: `document` is FormData with the original invoice in `file` (mandatory). */
export async function recordInvoiceRecordAction(input: unknown, document?: FormData | null) {
  return runAction(async (a) => {
    const r = await recordInvoiceRecord(a, input, await fileOf(document));
    return { id: r.id, number: r.number, advanceApplied: r.advance?.total ?? "0.00" };
  }, P);
}
export async function cancelInvoiceRecordAction(id: string, version: number, reason: string) {
  return runAction(async (a) => {
    await cancelInvoiceRecord(a, String(id), Number(version), reason ? String(reason) : null);
  }, P);
}
export async function linkLegacyInvoiceToRecordAction(invoiceId: string, input: unknown, document?: FormData | null) {
  return runAction(async (a) => {
    await linkLegacyInvoiceToRecord(a, String(invoiceId), input, await fileOf(document));
  }, P);
}
/** "Client accepted": certify the running bill as claimed (no invoice is generated). */
export async function acceptRaBillAction(id: string, input: unknown) {
  return runAction(async (a) => acceptRaBill(a, String(id), input), P);
}

/** Record a credit note made in the accounting software against an invoice record (document mandatory). */
export async function recordCreditNoteAction(input: unknown, document?: FormData | null) {
  return runAction(async (a) => {
    const r = await recordClientCreditNote(a, input, await fileOf(document));
    return { id: r.id };
  }, [...P, "/notes"]);
}
