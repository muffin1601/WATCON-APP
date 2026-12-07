import "server-only";
import { z } from "zod";
import type { DocumentData } from "firebase-admin/firestore";
import { dec } from "@/lib/firebase/numbers";
import { COL } from "@/lib/firebase/paths";
import { ref } from "@/lib/firebase/store";
import { ValidationError } from "@/lib/errors";
import { optionalText, uuid } from "@/lib/validations/common";
import { parseInput, requireAnyPermission } from "@/modules/commercial/core";
import { startOfToday } from "@/modules/tasks/rules";
import { certifyRaBill } from "./ra-bill.fs";
import type { Api } from "./quick-bill.types";

const schema = z.object({ clientCertRef: optionalText("Client reference", 100), issue: z.boolean().default(true) });

async function loadBill(orgId: string, id: string): Promise<DocumentData & { id: string }> {
  const s = await ref(orgId, COL.raBills, id).get();
  if (!s.exists) throw new ValidationError("Running bill not found.");
  return { ...s.data()!, id: s.id };
}

/** "Client accepted": certifies every line at its claimed quantity with the existing deductions — nothing else. */
export const acceptRaBill: Api["acceptRaBill"] = async (actor, raBillId, input) => {
  requireAnyPermission(actor, ["rabill.certify", "rabill.manage"], "You do not have permission to record client certification.");
  const data = parseInput(schema, input);
  const id = parseInput(uuid, raBillId);
  const bill = await loadBill(actor.organizationId, id);
  if (!["SUBMITTED", "DISPUTED"].includes(bill.status)) throw new ValidationError("Only a bill submitted to the client can be accepted.");
  await certifyRaBill(actor, id, bill.version, {
    clientCertRef: data.clientCertRef ?? "Accepted as claimed",
    clientCertDate: startOfToday().toISOString().slice(0, 10),
    otherDeductions: dec.money(bill.otherDeductions ?? 0),
    deductionNotes: bill.deductionNotes ?? null,
    lines: ((bill.lines ?? []) as { id: string; claimedQty: number }[]).map((l) => ({ lineId: l.id, certifiedQty: dec.qty(l.claimedQty) })),
  });
  return { certified: true };
};

/** "Record client payment" on a running bill: nothing is generated; the receipt pays bills automatically (settlement). */
export const raBillPaymentTarget: Api["raBillPaymentTarget"] = async (actor, raBillId) => {
  requireAnyPermission(actor, ["payments.manage"], "You do not have permission to record payments.");
  const id = parseInput(uuid, raBillId);
  const bill = await loadBill(actor.organizationId, id);
  if (["DRAFT", "INTERNAL_REVIEW"].includes(bill.status)) throw new ValidationError("Submit the bill to the client first.");
  if (bill.status === "CANCELLED") throw new ValidationError("This running bill is cancelled.");
  if (bill.status === "PAID") throw new ValidationError("This running bill is already fully paid.");
  return { invoiceId: null as string | null, projectId: bill.projectId as string, partyId: bill.partyId as string, soId: (bill.soId ?? null) as string | null, paidFromAdvance: false, invoiceNumber: null as string | null };
};
