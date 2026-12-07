"use server";

import { runAction } from "@/lib/actions";
import { cancelClientCreditNote, recordClientCreditNote } from "./credit-note-record";
import { cancelInvoiceRecord, recordInvoiceRecord } from "./invoice-record";

const P = ["/invoice-records", "/sales-orders", "/running-bills", "/projects", "/payments", "/accounts", "/dashboard"];

async function fileOf(form?: FormData | null) {
  const file = form?.get("file");
  return file instanceof File && file.size > 0 ? { fileName: file.name, bytes: new Uint8Array(await file.arrayBuffer()) } : null;
}

/** Record a Tally invoice: `document` is FormData with the original invoice in `file` (mandatory). */
export async function recordInvoiceRecordAction(input: unknown, document?: FormData | null) {
  return runAction(async (a) => {
    const r = await recordInvoiceRecord(a, input, await fileOf(document));
    return { id: r.id, number: r.number };
  }, P);
}
export async function cancelInvoiceRecordAction(id: string, version: number, reason: string) {
  return runAction(async (a) => {
    await cancelInvoiceRecord(a, String(id), Number(version), reason ? String(reason) : null);
  }, P);
}
/** Record a credit note made in Tally against an invoice record (document mandatory). */
export async function recordCreditNoteAction(input: unknown, document?: FormData | null) {
  return runAction(async (a) => {
    const r = await recordClientCreditNote(a, input, await fileOf(document));
    return { id: r.id };
  }, [...P, "/notes"]);
}
export async function cancelCreditNoteRecordAction(id: string, version: number, reason: string) {
  return runAction(async (a) => {
    await cancelClientCreditNote(a, String(id), Number(version), reason ? String(reason) : null);
  }, [...P, "/notes"]);
}
