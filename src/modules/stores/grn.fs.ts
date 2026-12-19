import "server-only";
import { FieldValue, type DocumentData, type Transaction } from "firebase-admin/firestore";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { lockAttachmentsInTx } from "@/lib/firebase/attachments";
import { COL } from "@/lib/firebase/paths";
import { allocateDocNumber, auditTx, col, deterministicUuid, newId, nowTs, ref, touch } from "@/lib/firebase/store";
import { addQty, cmpQty, subQty, unitRate } from "@/lib/money";
import { can, type Actor } from "@/lib/permissions/definitions";
import { toDbDate } from "@/lib/validations/common";
import { isSuperAdmin, parseInput, requireAnyPermission, requirePermission, requireSuperAdmin } from "@/modules/commercial/core";
import {
  assertProjectUsableFs,
  assertTransition,
  dec,
  enc,
  getCommercialSettingsFs,
  idemRef,
  isOpenForReceipt,
  itemBrandsById,
  locationsById,
  m2,
  partiesById,
  poReceiptStatus,
  prepareDeliveryRefresh,
  projectRefs,
  q3,
  readIdempotent,
  scopeFilter,
  soAuthorityFs,
  systemLocationsFs,
  writePmDelta,
  type PmDelta,
} from "@/modules/commercial/core.fs";
import { StockPosting, reversalMove } from "@/modules/inventory/engine.fs";
import { balancesFor } from "@/modules/inventory/reservations.fs";
import { startOfToday } from "@/modules/tasks/rules";
import type { Api } from "./grn.types";
import { grnListQuerySchema, grnSchema } from "./grn.shared";
import { evaluateProof, missingProofMessage, type ProofFile } from "./proof-rules";
import { addDelta, assertProofStored, dateOf, dateReq, mergeDeltas, proofFiles, userRefs, type Doc } from "./shared.fs";

/**
 * Material receipts (GRN) on Firestore — same rules as grn.ts:
 *   DRAFT → (proof complete) "Confirm receipt" = POSTED in ONE transaction | REJECTED / CANCELLED
 *   POSTED → REVERSED (Super Admin; opposite stock entries; refused once billed)
 * Stock increases ONLY at posting, ONLY by the accepted quantity, ONLY at the receiving location,
 * through the stock engine (one movement per receipt line: key `grn:<id>:<lineId>`). The PO lines are
 * read in the posting transaction, so two receipts racing for the same PO quantity cannot both pass
 * the over-receipt check. Proof files are re-read in the transaction and locked when posted.
 */

type GrnInput = ReturnType<typeof grnSchema.parse>;

const pendingOnPoLine = (l: DocumentData) => Math.max(0, (l.quantity ?? 0) - (l.acceptedQty ?? 0));
const inTransitOnChallanLine = (l: DocumentData) => (l.quantity ?? 0) - (l.receivedQty ?? 0) - (l.writtenOffQty ?? 0);

type Source = { kind: "po"; po: Doc } | { kind: "challan"; challan: Doc };

async function loadSource(actor: Actor, data: { poId: string | null; challanId: string | null }): Promise<Source> {
  if (!!data.poId === !!data.challanId) throw new ValidationError("Choose the purchase order or the challan being received.");
  const visible = await scopeFilter(actor);
  if (data.poId) {
    const s = await ref(actor.organizationId, COL.purchaseOrders, data.poId).get();
    if (!s.exists || !visible(s.get("projectId"))) throw new NotFoundError("Purchase order");
    return { kind: "po", po: { ...s.data()!, id: s.id } };
  }
  const s = await ref(actor.organizationId, COL.challans, data.challanId!).get();
  if (!s.exists || !visible(s.get("projectId"))) throw new NotFoundError("Challan");
  return { kind: "challan", challan: { ...s.data()!, id: s.id } };
}

/** Validates lines against the source and returns line docs (qty ints) to persist. */
function buildLines(source: Source, lines: GrnInput["lines"], allowUnapproved: boolean) {
  const out: DocumentData[] = [];
  let lineNo = 0;
  for (const [i, l] of lines.entries()) {
    const acc = subQty(l.receivedQty, addQty(l.damagedQty, l.rejectedQty));
    if (cmpQty(acc, "0") < 0) throw new ValidationError(`Line ${i + 1}: damaged + rejected cannot exceed the received quantity.`, { [`lines.${i}.damagedQty`]: "More than received." });
    if (cmpQty(l.receivedQty, "0") === 0) continue;
    if (source.kind === "po") {
      const po = source.po;
      if (!isOpenForReceipt(po.status, allowUnapproved)) throw new ValidationError(`PO ${po.number} is ${String(po.status).toLowerCase().replace(/_/g, " ")}; material can only be received against approved, open purchase orders.`);
      const pl = ((po.lines ?? []) as DocumentData[]).find((x) => x.id === l.poLineId);
      if (!pl) throw new ValidationError("A line does not belong to the purchase order.", { [`lines.${i}.poLineId`]: "Invalid line." });
      out.push({ id: newId(), lineNo: ++lineNo, poLineId: pl.id, challanLineId: null, itemBrandId: pl.itemBrandId, itemId: pl.itemId, expectedQty: pendingOnPoLine(pl), receivedQty: enc.qty(l.receivedQty), acceptedQty: enc.qty(acc), damagedQty: enc.qty(l.damagedQty), rejectedQty: enc.qty(l.rejectedQty), unitCost: enc.rate(unitRate(m2(pl.taxable), q3(pl.quantity))), billedQty: 0, remarks: l.remarks });
    } else {
      const c = source.challan;
      if (!["DISPATCHED", "PARTIALLY_RECEIVED"].includes(c.status) || !["ISSUE_TO_SITE", "SITE_TO_SITE", "RETURN_TO_STORE"].includes(c.type)) throw new ValidationError(`Challan ${c.number} is not awaiting receipt.`);
      const cl = ((c.lines ?? []) as DocumentData[]).find((x) => x.id === l.challanLineId);
      if (!cl) throw new ValidationError("A line does not belong to the challan.", { [`lines.${i}.challanLineId`]: "Invalid line." });
      if (cmpQty(l.rejectedQty, "0") > 0) throw new ValidationError("For internal transfers record damaged quantity; shortages stay in transit until the discrepancy is closed.", { [`lines.${i}.rejectedQty`]: "Use damaged / short." });
      out.push({ id: newId(), lineNo: ++lineNo, poLineId: null, challanLineId: cl.id, itemBrandId: cl.itemBrandId, itemId: cl.itemId, expectedQty: inTransitOnChallanLine(cl), receivedQty: enc.qty(l.receivedQty), acceptedQty: enc.qty(acc), damagedQty: enc.qty(l.damagedQty), rejectedQty: 0, unitCost: null, billedQty: 0, remarks: l.remarks });
    }
  }
  if (!out.length) throw new ValidationError("Enter the received quantity for at least one line.");
  return out;
}

function headerFrom(source: Source) {
  if (source.kind === "po") return { poId: source.po.id, challanId: null, projectId: source.po.projectId ?? null, locationId: source.po.deliveryLocationId as string, partyId: source.po.partyId as string };
  const c = source.challan;
  return { poId: null, challanId: c.id, projectId: (c.toProjectId as string | null) ?? c.projectId ?? null, locationId: c.toLocationId as string, partyId: null };
}

async function resolveLocation(actor: Actor, source: Source, requested: string | null) {
  if (source.kind === "challan") return source.challan.toLocationId as string;
  if (!requested || requested === source.po.deliveryLocationId) return source.po.deliveryLocationId as string;
  const loc = (await locationsById(actor.organizationId)).get(requested);
  if (!loc || loc.status !== "ACTIVE" || loc.type !== "WAREHOUSE") throw new ValidationError("Receive into the PO's delivery location or an active warehouse.", { locationId: "Choose the site store or a warehouse." });
  return loc.id;
}

const proofInput = (grn: DocumentData) => ({ poId: grn.poId ?? null, challanId: grn.challanId ?? null, lines: ((grn.lines ?? []) as DocumentData[]).map((l) => ({ damagedQty: q3(l.damagedQty), rejectedQty: q3(l.rejectedQty) })) });

/** Mandatory proof of a receipt from its live (non-archived) Firebase attachments. */
export async function receiptProofStatusFs(orgId: string, grn: DocumentData & { id: string }, tx: Transaction | null = null) {
  const files: ProofFile[] = grn.poId || grn.challanId ? await proofFiles(tx, orgId, "grn", grn.id) : [];
  return { status: evaluateProof(proofInput(grn), files), files };
}

/** Submit / confirm / post: the proof must exist in Cloud Storage under this receipt, not just as metadata. */
async function assertReceiptProofStored(orgId: string, grnId: string) {
  await assertProofStored(orgId, "grn", grnId, await proofFiles(null, orgId, "grn", grnId));
}

export const createGrn: Api["createGrn"] = async (actor, input) => {
  requirePermission(actor, "grn.create");
  const data = parseInput(grnSchema, input);
  const orgId = actor.organizationId;
  const prior = await readIdempotent(orgId, "grn", data.clientKey);
  if (prior) return { id: prior.id, number: prior.number, duplicate: true };
  const settings = await getCommercialSettingsFs(orgId);
  const source = await loadSource(actor, data);
  const head = { ...headerFrom(source), locationId: await resolveLocation(actor, source, data.locationId) };
  if (head.projectId) await assertProjectUsableFs(actor, head.projectId);
  const lines = buildLines(source, data.lines, settings.allowReceiptOnUnapprovedPo);
  // Proof is uploaded to the saved draft, so a brand-new receipt can never be submitted directly.
  if (data.submit) throw new ValidationError(missingProofMessage(evaluateProof(proofInput({ ...head, lines }), []).missing) + " Save it as a draft, add the files, then submit.", { proof: "Proof required." });
  const [projects, parties] = await Promise.all([projectRefs(orgId), partiesById(orgId)]);
  const id = newId();
  const sourceNumber = source.kind === "po" ? source.po.number : source.challan.number;
  return adminDb().runTransaction(async (tx) => {
    const idem = await tx.get(idemRef(orgId, "grn", data.clientKey));
    if (idem.exists) return { id: idem.get("id") as string, number: idem.get("number") as string, duplicate: true };
    const number = await allocateDocNumber(tx, orgId, "GRN", toDbDate(data.receiptDate)!);
    const now = nowTs();
    tx.create(ref(orgId, COL.grns, id), {
      organizationId: orgId,
      number,
      ...head,
      projectCode: projects(head.projectId)?.code ?? null,
      partyName: head.partyId ? (parties.get(head.partyId)?.name ?? null) : null,
      sourceNumber,
      receiptDate: data.receiptDate,
      supplierChallanNo: data.supplierChallanNo,
      supplierInvoiceNo: data.supplierInvoiceNo,
      vehicleNo: data.vehicleNo,
      receivedByName: data.receivedByName,
      remarks: data.remarks,
      latitude: data.latitude,
      longitude: data.longitude,
      clientKey: data.clientKey,
      status: "DRAFT",
      statusNote: null,
      version: 1,
      createdById: actor.id,
      submittedById: null,
      submittedAt: null,
      postedById: null,
      postedAt: null,
      reversedById: null,
      reversedAt: null,
      createdAt: now,
      updatedAt: now,
      lines,
    });
    tx.create(idemRef(orgId, "grn", data.clientKey), { kind: "grn", id, number, createdAt: now });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "grn.created", entityType: "grn", entityId: id, projectId: head.projectId, summary: `Recorded draft receipt ${number} against ${sourceNumber} (${lines.length} lines)` });
    return { id, number, duplicate: false };
  });
};

async function loadGrn(actor: Actor, id: string): Promise<Doc> {
  const s = await ref(actor.organizationId, COL.grns, id).get();
  if (!s.exists || !(await scopeFilter(actor))(s.get("projectId"))) throw new NotFoundError("Receipt");
  return { ...s.data()!, id: s.id };
}

export const updateGrn: Api["updateGrn"] = async (actor, id, version, input) => {
  requirePermission(actor, "grn.create");
  const data = parseInput(grnSchema, input);
  const orgId = actor.organizationId;
  const grn = await loadGrn(actor, id);
  if (!["DRAFT", "REJECTED"].includes(grn.status)) throw new ValidationError("Only draft or rejected receipts can be edited.");
  if ((grn.poId ?? null) !== data.poId || (grn.challanId ?? null) !== data.challanId) throw new ValidationError("The source document of a receipt cannot change.");
  const settings = await getCommercialSettingsFs(orgId);
  const source = await loadSource(actor, data);
  const lines = buildLines(source, data.lines, settings.allowReceiptOnUnapprovedPo);
  const locationId = await resolveLocation(actor, source, data.locationId);
  if (data.submit) {
    const { status } = await receiptProofStatusFs(orgId, { ...grn, lines });
    if (!status.complete) throw new ValidationError(missingProofMessage(status.missing), { proof: status.missing.join(", ") });
    await assertReceiptProofStored(orgId, id);
  }
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref(orgId, COL.grns, id));
    assertTransition(snap.data(), ["DRAFT", "REJECTED"], version, "receipt");
    const fields = { locationId, receiptDate: data.receiptDate, supplierChallanNo: data.supplierChallanNo, supplierInvoiceNo: data.supplierInvoiceNo, vehicleNo: data.vehicleNo, receivedByName: data.receivedByName, remarks: data.remarks, latitude: data.latitude, longitude: data.longitude, statusNote: null, lines };
    if (data.submit) {
      // Confirming posts to stock in the same transaction (no separate verification step).
      const post = await preparePost(tx, actor, { ...snap.data()!, ...fields, id }, ["DRAFT", "REJECTED"]);
      tx.update(ref(orgId, COL.grns, id), { ...fields, updatedAt: nowTs() });
      auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "grn.updated", entityType: "grn", entityId: id, projectId: grn.projectId ?? null, summary: `Edited receipt ${grn.number} and confirmed it` });
      post();
    } else {
      tx.update(ref(orgId, COL.grns, id), { ...fields, status: "DRAFT", submittedById: null, submittedAt: null, version: FieldValue.increment(1), updatedAt: nowTs() });
      auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "grn.updated", entityType: "grn", entityId: id, projectId: grn.projectId ?? null, summary: `Edited receipt ${grn.number}` });
    }
  });
};

/**
 * READ phase of posting (the caller already read the GRN in `tx` and checked its version).
 * Reads proof, PO / challan, requirements, Sales-Order authority and balances; prepares the stock
 * engine and the delivery refresh. Returns the WRITE phase.
 */
async function preparePost(tx: Transaction, actor: Actor, grn: Doc, from: string[]): Promise<() => void> {
  const orgId = actor.organizationId;
  if (!from.includes(grn.status)) throw new ValidationError(grn.status === "POSTED" ? "This receipt is already posted." : "This receipt cannot be posted in its current state.");
  // Proof re-checked here, inside the posting transaction (files could have been archived meanwhile).
  const { status: proof, files } = await receiptProofStatusFs(orgId, grn, tx);
  if (!proof.complete) throw new ValidationError(missingProofMessage(proof.missing), { proof: proof.missing.join(", ") });
  const settings = await getCommercialSettingsFs(orgId);
  const today = startOfToday();
  const sys = await systemLocationsFs(orgId);
  const lines = (grn.lines ?? []) as DocumentData[];
  const stock = new StockPosting(tx, orgId, actor.id, today);
  const docDeltas = new Map<string, PmDelta>();
  const writes: (() => void)[] = [];
  const now = nowTs();
  let sourceNumber: string | null = null;
  const projectIds: (string | null)[] = [grn.projectId ?? null];

  if (grn.poId) {
    const poSnap = await tx.get(ref(orgId, COL.purchaseOrders, grn.poId));
    const po = poSnap.data();
    if (!po) throw new ValidationError("The purchase order of this receipt no longer exists.");
    sourceNumber = po.number;
    if (!isOpenForReceipt(po.status, settings.allowReceiptOnUnapprovedPo)) throw new ValidationError(`PO ${po.number} is no longer open for receipt (${String(po.status).toLowerCase().replace(/_/g, " ")}). Reject this receipt.`);
    const tolerance = enc.pct(settings.receiptTolerancePct);
    const poLines = ((po.lines ?? []) as DocumentData[]).map((l) => ({ ...l }));
    const loc = (await locationsById(orgId)).get(grn.locationId);
    // Requirements of the lines (combined / general POs into a warehouse: reserve for the line's project).
    const reqIds = [...new Set(lines.map((l) => poLines.find((p) => p.id === l.poLineId)?.requirementId).filter((x): x is string => !!x))];
    const reqSnaps = loc?.type === "WAREHOUSE" && reqIds.length ? await tx.getAll(...reqIds.map((r) => ref(orgId, COL.requirements, r))) : [];
    const reqProject = new Map(reqSnaps.filter((s) => s.exists && s.get("projectId")).map((s) => [s.id, s.get("projectId") as string]));
    const reserveWanted = new Map<string, Map<string, number>>(); // project → ib → qty
    for (const l of lines) {
      const pl = poLines.find((p) => p.id === l.poLineId);
      if (!pl) throw new ValidationError("A PO line of this receipt no longer exists.");
      const allowed = (pl.quantity ?? 0) + Math.round(((pl.quantity ?? 0) * tolerance) / 10000);
      const after = (pl.acceptedQty ?? 0) + (l.acceptedQty ?? 0);
      if (after > allowed) throw new ValidationError(`Line ${l.lineNo}: accepting ${q3(l.acceptedQty)} would exceed the ordered quantity (${q3(pl.quantity)}, already accepted ${q3(pl.acceptedQty)}${tolerance > 0 ? `, tolerance ${settings.receiptTolerancePct}%` : ""}). Another receipt may have been posted first — edit this receipt.`);
      pl.receivedQty = (pl.receivedQty ?? 0) + (l.receivedQty ?? 0);
      pl.acceptedQty = after;
      pl.rejectedQty = (pl.rejectedQty ?? 0) + (l.damagedQty ?? 0) + (l.rejectedQty ?? 0);
      if ((l.acceptedQty ?? 0) > 0) {
        stock.move({ itemBrandId: l.itemBrandId, locationId: grn.locationId, projectId: grn.projectId ?? null, type: "RECEIPT", direction: "IN", quantity: q3(l.acceptedQty), txnDate: today, reference: `${grn.number} / ${po.number}`, unitCost: l.unitCost !== null && l.unitCost !== undefined ? dec.rate(l.unitCost) : null, idempotencyKey: `grn:${grn.id}:${l.id}`, sourceType: "grn", sourceId: grn.id });
        const p = pl.requirementId ? reqProject.get(pl.requirementId) : undefined;
        if (p) {
          const m = reserveWanted.get(p) ?? new Map<string, number>();
          m.set(l.itemBrandId, (m.get(l.itemBrandId) ?? 0) + l.acceptedQty);
          reserveWanted.set(p, m);
        }
      }
      const dmg = (l.damagedQty ?? 0) + (l.rejectedQty ?? 0);
      if (grn.projectId && dmg) addDelta(docDeltas, grn.projectId, l.itemBrandId, { grnDamagedRejected: dmg });
    }
    // Received into a warehouse for a project's requirement: keep it for that project (capped by its SO need).
    if (reserveWanted.size) {
      const names = await itemBrandsById(orgId);
      for (const [projectId, byIb] of reserveWanted) {
        const ibs = [...byIb.keys()];
        const auth = await soAuthorityFs(tx, orgId, projectId, ibs, names);
        const balances = await balancesFor(tx, orgId, [...new Set(ibs.flatMap((ib) => auth.get(ib)!.brands))]);
        // Brands of one item share the Sales Order's allowance: what is reserved in any of them counts.
        const roomLeft = new Map<string, number>();
        for (const ib of ibs) {
          const a = auth.get(ib)!;
          if (!roomLeft.has(a.group)) roomLeft.set(a.group, enc.qty(a.remaining) - balances.filter((b) => a.brands.includes(b.itemBrandId)).reduce((x, b) => x + (b.reservedBy?.[projectId] ?? 0), 0));
        }
        for (const ib of ibs) {
          const group = auth.get(ib)!.group;
          const room = roomLeft.get(group)!;
          const take = Math.min(byIb.get(ib)!, room);
          roomLeft.set(group, room - Math.max(0, take));
          const lineId = lines.find((x) => x.itemBrandId === ib)?.id ?? ib;
          if (take > 0) stock.reserve({ id: deterministicUuid("grn-reserve", orgId, grn.id, lineId), projectId, itemBrandId: ib, locationId: grn.locationId, quantity: dec.qty(take), notes: `Received on ${grn.number} for the project's Sales Order`, auto: true });
        }
        projectIds.push(projectId);
      }
    }
    const nextPo = { ...po, lines: poLines };
    const status = poReceiptStatus(nextPo);
    writes.push(() => tx.update(poSnap.ref, { lines: poLines, status, ...(status !== po.status ? { version: FieldValue.increment(1) } : {}), updatedAt: now }));
    const rates = new Map(lines.filter((l) => l.unitCost !== null && l.unitCost !== undefined && (l.acceptedQty ?? 0) > 0).map((l) => [l.itemBrandId as string, l.unitCost as number]));
    if (rates.size) writes.push(() => {
      for (const [ib, rate] of rates) tx.update(ref(orgId, COL.itemBrands, ib), { lastPurchaseRate: rate, updatedAt: now });
      touch(tx, orgId, COL.itemBrands);
    });
  } else if (grn.challanId) {
    const cSnap = await tx.get(ref(orgId, COL.challans, grn.challanId));
    const c = cSnap.data();
    if (!c) throw new ValidationError("The challan of this receipt no longer exists.");
    sourceNumber = c.number;
    const cLines = ((c.lines ?? []) as DocumentData[]).map((l) => ({ ...l }));
    const destProject = (c.toProjectId as string | null) ?? null;
    for (const l of lines) {
      const cl = cLines.find((x) => x.id === l.challanLineId);
      if (!cl) throw new ValidationError("A challan line of this receipt no longer exists.");
      const transit = inTransitOnChallanLine(cl);
      if ((l.receivedQty ?? 0) > transit) throw new ValidationError(`Line ${l.lineNo}: only ${q3(transit)} is still in transit on this challan. Another receipt may have been posted first.`);
      cl.receivedQty = (cl.receivedQty ?? 0) + (l.receivedQty ?? 0);
      cl.damagedQty = (cl.damagedQty ?? 0) + (l.damagedQty ?? 0);
      const base = { itemBrandId: l.itemBrandId, projectId: grn.projectId ?? null, txnDate: today, reference: grn.number, sourceType: "grn", sourceId: grn.id };
      // Out of transit for everything that physically arrived; good stock into the destination, damaged into quarantine.
      stock.move({ ...base, locationId: sys.TRANSIT, type: "TRANSFER_OUT", direction: "OUT", quantity: q3(l.receivedQty), idempotencyKey: `grn:${grn.id}:${l.id}:transit` });
      if ((l.acceptedQty ?? 0) > 0) stock.move({ ...base, locationId: grn.locationId, type: "TRANSFER_IN", direction: "IN", quantity: q3(l.acceptedQty), idempotencyKey: `grn:${grn.id}:${l.id}` });
      if ((l.damagedQty ?? 0) > 0) stock.move({ ...base, locationId: sys.QUARANTINE, type: "TRANSFER_IN", direction: "IN", quantity: q3(l.damagedQty), remarks: "Damaged in transit", idempotencyKey: `grn:${grn.id}:${l.id}:damaged` });
      if (destProject) addDelta(docDeltas, destProject, l.itemBrandId, { challan: { received: l.receivedQty ?? 0, damaged: l.damagedQty ?? 0 } });
    }
    projectIds.push(destProject, c.projectId ?? null);
    const status = challanStatusOf({ ...c, lines: cLines });
    writes.push(() => tx.update(cSnap.ref, { lines: cLines, status, ...(status !== c.status ? { version: FieldValue.increment(1) } : {}), updatedAt: now }));
  }
  const locProject = (await locationsById(orgId)).get(grn.locationId)?.projectId ?? null;
  projectIds.push(locProject);
  await stock.prepare();
  const commitDelivery = await prepareDeliveryRefresh(tx, orgId, actor.id, projectIds, mergeDeltas(stock.flows, docDeltas));
  return () => {
    tx.update(ref(orgId, COL.grns, grn.id), { status: "POSTED", postedById: actor.id, postedAt: now, ...(grn.submittedById ? {} : { submittedById: actor.id, submittedAt: now }), statusNote: null, version: FieldValue.increment(1), updatedAt: now });
    for (const w of writes) w();
    for (const [k, d] of docDeltas) {
      const [p, ib] = k.split("__") as [string, string];
      writePmDelta(tx, orgId, p, ib, d);
    }
    lockAttachmentsInTx(tx, orgId, files.map((f) => f.id));
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "grn.posted", entityType: "grn", entityId: grn.id, projectId: grn.projectId ?? null, summary: `Posted receipt ${grn.number}${sourceNumber ? ` against ${sourceNumber}` : ""} to stock` });
    stock.commit();
    commitDelivery();
  };
}

/** Internal challans: receipt status from line counters. */
export function challanStatusOf(c: DocumentData): string {
  if (!["DISPATCHED", "PARTIALLY_RECEIVED", "RECEIVED"].includes(c.status)) return c.status;
  const lines = (c.lines ?? []) as DocumentData[];
  const done = lines.every((l) => (l.receivedQty ?? 0) + (l.writtenOffQty ?? 0) >= (l.quantity ?? 0));
  const any = lines.some((l) => (l.receivedQty ?? 0) > 0);
  return done ? "RECEIVED" : any ? "PARTIALLY_RECEIVED" : "DISPATCHED";
}

async function postInTx(actor: Actor, id: string, version: number, from: string[]) {
  const orgId = actor.organizationId;
  await assertReceiptProofStored(orgId, id);
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref(orgId, COL.grns, id));
    assertTransition(snap.data(), from, version, "receipt");
    const commit = await preparePost(tx, actor, { ...snap.data()!, id }, from);
    commit();
  });
}

export const postGrn: Api["postGrn"] = async (actor, id, version) => {
  requireAnyPermission(actor, ["grn.create", "grn.post"], "You do not have permission to post receipts.");
  const grn = await loadGrn(actor, id);
  if (grn.status !== "SUBMITTED") throw new ValidationError(grn.status === "POSTED" ? "This receipt is already posted." : "Only submitted receipts can be posted.");
  await postInTx(actor, id, version, ["SUBMITTED"]);
};

export const grnAction: Api["grnAction"] = async (actor, id, action, opts) => {
  const orgId = actor.organizationId;
  const grn = await loadGrn(actor, id);
  const log = (tx: Transaction, verb: string) => auditTx(tx, { organizationId: orgId, actorId: actor.id, action: `grn.${action}`, entityType: "grn", entityId: id, projectId: grn.projectId ?? null, summary: `${verb} receipt ${grn.number}${opts.note ? ` – ${opts.note}` : ""}` });
  const simple = (from: string[], data: Record<string, unknown>, verb: string) =>
    adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(ref(orgId, COL.grns, id));
      assertTransition(snap.data(), from, opts.version, "receipt");
      tx.update(snap.ref, { ...data, version: FieldValue.increment(1), updatedAt: nowTs() });
      log(tx, verb);
    });
  if (action === "submit") {
    // "Confirm receipt" (with complete proof) posts straight to stock.
    requirePermission(actor, "grn.create");
    const { status } = await receiptProofStatusFs(orgId, grn);
    if (!status.complete) throw new ValidationError(missingProofMessage(status.missing), { proof: status.missing.join(", ") });
    await postInTx(actor, id, opts.version, ["DRAFT", "REJECTED"]);
    return;
  }
  if (!opts.note) throw new ValidationError("Give a reason.", { note: "Reason is required." });
  if (action === "reject") {
    requireAnyPermission(actor, ["grn.create", "grn.post"]);
    await simple(["SUBMITTED"], { status: "REJECTED", statusNote: opts.note }, "Returned for correction");
    return;
  }
  if (action === "cancel") {
    if (!can(actor, "grn.post") && grn.createdById !== actor.id) throw new ForbiddenError();
    await simple(["DRAFT", "SUBMITTED", "REJECTED"], { status: "CANCELLED", statusNote: opts.note }, "Cancelled");
    return;
  }
  // Reverse a posted receipt: opposite stock entries + counters back, never edits the original postings.
  requireSuperAdmin(actor, "reverse a posted receipt");
  if (grn.directChallanId) throw new ValidationError("This receipt was posted by a direct-supply challan (supplier → client site), and the material was delivered to the client in the same step. It cannot be reversed on its own; record a return from the client instead.");
  if (((grn.lines ?? []) as DocumentData[]).some((l) => (l.billedQty ?? 0) > 0)) throw new ValidationError("Supplier bills are matched to this receipt. Cancel those bills before reversing it.");
  const today = startOfToday();
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref(orgId, COL.grns, id));
    assertTransition(snap.data(), ["POSTED"], opts.version, "receipt");
    const g = { ...snap.data()!, id } as Doc;
    const lines = (g.lines ?? []) as DocumentData[];
    const moves = await tx.get(col(orgId, COL.stockMovements).where("sourceType", "==", "grn").where("sourceId", "==", id));
    const originals = moves.docs.filter((m) => m.get("type") !== "REVERSAL" && !moves.docs.some((r) => r.get("reversalOfId") === m.id));
    const stock = new StockPosting(tx, orgId, actor.id, today);
    // Reservations made when this receipt landed in a warehouse are released first.
    const resIds = lines.map((l) => deterministicUuid("grn-reserve", orgId, id, l.id));
    const resSnaps = resIds.length ? await tx.getAll(...resIds.map((r) => ref(orgId, COL.stockReservations, r))) : [];
    for (const r of resSnaps) if (r.exists && r.get("status") === "ACTIVE") stock.release(r.id, `Receipt ${g.number} reversed`, "system");
    // Newest first, like the PostgreSQL reversal.
    originals.sort((a, b) => (b.get("createdAt")?.toMillis?.() ?? 0) - (a.get("createdAt")?.toMillis?.() ?? 0));
    for (const m of originals) stock.move(reversalMove({ id: m.id, data: m.data() }, `Reversal of ${g.number}: ${opts.note}`, today));
    const docDeltas = new Map<string, PmDelta>();
    const writes: (() => void)[] = [];
    const now = nowTs();
    const projectIds: (string | null)[] = [g.projectId ?? null, (await locationsById(orgId)).get(g.locationId)?.projectId ?? null];
    if (g.poId) {
      const poSnap = await tx.get(ref(orgId, COL.purchaseOrders, g.poId));
      const po = poSnap.data()!;
      const poLines = ((po.lines ?? []) as DocumentData[]).map((l) => ({ ...l }));
      for (const l of lines) {
        const pl = poLines.find((p) => p.id === l.poLineId);
        if (!pl) continue;
        pl.receivedQty = (pl.receivedQty ?? 0) - (l.receivedQty ?? 0);
        pl.acceptedQty = (pl.acceptedQty ?? 0) - (l.acceptedQty ?? 0);
        pl.rejectedQty = (pl.rejectedQty ?? 0) - (l.damagedQty ?? 0) - (l.rejectedQty ?? 0);
        const dmg = (l.damagedQty ?? 0) + (l.rejectedQty ?? 0);
        if (g.projectId && dmg) addDelta(docDeltas, g.projectId, l.itemBrandId, { grnDamagedRejected: -dmg });
      }
      const status = poReceiptStatus({ ...po, lines: poLines });
      writes.push(() => tx.update(poSnap.ref, { lines: poLines, status, ...(status !== po.status ? { version: FieldValue.increment(1) } : {}), updatedAt: now }));
    }
    if (g.challanId) {
      const cSnap = await tx.get(ref(orgId, COL.challans, g.challanId));
      const c = cSnap.data()!;
      const cLines = ((c.lines ?? []) as DocumentData[]).map((l) => ({ ...l }));
      for (const l of lines) {
        const cl = cLines.find((x) => x.id === l.challanLineId);
        if (!cl) continue;
        cl.receivedQty = (cl.receivedQty ?? 0) - (l.receivedQty ?? 0);
        cl.damagedQty = (cl.damagedQty ?? 0) - (l.damagedQty ?? 0);
        if (c.toProjectId) addDelta(docDeltas, c.toProjectId, l.itemBrandId, { challan: { received: -(l.receivedQty ?? 0), damaged: -(l.damagedQty ?? 0) } });
      }
      projectIds.push(c.toProjectId ?? null);
      const status = challanStatusOf({ ...c, lines: cLines });
      writes.push(() => tx.update(cSnap.ref, { lines: cLines, status, ...(status !== c.status ? { version: FieldValue.increment(1) } : {}), updatedAt: now }));
    }
    await stock.prepare();
    const commitDelivery = await prepareDeliveryRefresh(tx, orgId, actor.id, projectIds, mergeDeltas(stock.flows, docDeltas));
    tx.update(snap.ref, { status: "REVERSED", reversedById: actor.id, reversedAt: now, statusNote: opts.note, version: FieldValue.increment(1), updatedAt: now });
    for (const w of writes) w();
    for (const [k, d] of docDeltas) {
      const [p, ib] = k.split("__") as [string, string];
      writePmDelta(tx, orgId, p, ib, d);
    }
    log(tx, "Reversed");
    stock.commit();
    commitDelivery();
  });
};

// ─────────────────────────── Queries ───────────────────────────

export const pendingDeliveries: Api["pendingDeliveries"] = async (actor, projectId) => {
  requirePermission(actor, "grn.view");
  const orgId = actor.organizationId;
  const settings = await getCommercialSettingsFs(orgId);
  const statuses = ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", ...(settings.allowReceiptOnUnapprovedPo ? ["PENDING_APPROVAL"] : [])];
  const [posSnap, chSnap, grnSnap, visible, projects, parties, locs] = await Promise.all([
    col(orgId, COL.purchaseOrders).where("status", "in", statuses).get(),
    col(orgId, COL.challans).where("status", "in", ["DISPATCHED", "PARTIALLY_RECEIVED"]).get(),
    col(orgId, COL.grns).where("status", "in", ["DRAFT", "SUBMITTED"]).get(),
    scopeFilter(actor),
    projectRefs(orgId),
    partiesById(orgId),
    locationsById(orgId),
  ]);
  const today = startOfToday();
  const proj = (id: string | null) => {
    const p = projects(id);
    return p ? { id: p.id, code: p.code } : null;
  };
  const pos = posSnap.docs
    .map((d) => ({ ...d.data(), id: d.id }) as Doc)
    .filter((p) => visible(p.projectId) && (!projectId || p.projectId === projectId))
    .sort((a, b) => String(a.expectedDate ?? "9999").localeCompare(String(b.expectedDate ?? "9999")))
    .map((p) => {
      const lines = (p.lines ?? []) as DocumentData[];
      const expected = dateOf(p.expectedDate);
      return { kind: "po" as const, id: p.id, number: p.number, party: parties.get(p.partyId)?.name ?? p.partyName ?? "—", project: proj(p.projectId ?? null), location: locs.get(p.deliveryLocationId)?.name ?? "—", expectedDate: expected?.toISOString() ?? null, overdue: !!expected && expected < today, pendingLines: lines.filter((l) => (l.quantity ?? 0) > (l.acceptedQty ?? 0)).length, pendingQty: dec.qty(lines.reduce((a, l) => a + pendingOnPoLine(l), 0)), inProgress: grnSnap.docs.filter((g) => g.get("poId") === p.id).length, status: p.status };
    });
  const challans = chSnap.docs
    .map((d) => ({ ...d.data(), id: d.id }) as Doc)
    .filter((c) => ["ISSUE_TO_SITE", "SITE_TO_SITE", "RETURN_TO_STORE"].includes(c.type) && visible(c.projectId) && (!projectId || c.projectId === projectId || c.toProjectId === projectId))
    .sort((a, b) => String(a.dispatchDate ?? "").localeCompare(String(b.dispatchDate ?? "")))
    .map((c) => {
      const lines = (c.lines ?? []) as DocumentData[];
      const expected = dateOf(c.expectedDate ?? c.dispatchDate);
      return { kind: "challan" as const, id: c.id, number: c.number, party: locs.get(c.fromLocationId)?.name ?? "—", project: proj(c.projectId ?? null), location: locs.get(c.toLocationId)?.name ?? "—", expectedDate: expected?.toISOString() ?? null, overdue: !!c.expectedDate && dateOf(c.expectedDate)! < today, pendingLines: lines.filter((l) => inTransitOnChallanLine(l) > 0).length, pendingQty: dec.qty(lines.reduce((a, l) => a + inTransitOnChallanLine(l), 0)), inProgress: 0, status: c.status };
    });
  return [...pos, ...challans].filter((d) => d.pendingLines > 0) as Awaited<ReturnType<Api["pendingDeliveries"]>>;
};

export const receiptSource: Api["receiptSource"] = async (actor, kind, id) => {
  requirePermission(actor, "grn.create");
  const orgId = actor.organizationId;
  const source = await loadSource(actor, kind === "po" ? { poId: id, challanId: null } : { poId: null, challanId: id });
  const [names, locs, projects, parties] = await Promise.all([itemBrandsById(orgId), locationsById(orgId), projectRefs(orgId), partiesById(orgId)]);
  const lineOf = (l: DocumentData, ordered: number, already: number, expected: number) => {
    const ib = names.get(l.itemBrandId);
    return { sourceLineId: l.id, itemBrandId: l.itemBrandId, item: { name: ib?.item.name ?? "Item", code: ib?.item.code ?? "", unit: ib?.item.unit ?? "" }, image: ib?.item.image ?? null, brand: ib?.brand.name ?? "", ordered: dec.qty(ordered), alreadyAccepted: dec.qty(already), expected: dec.qty(expected) };
  };
  const project = (pid: string | null) => {
    const p = projects(pid);
    return p ? { id: p.id, code: p.code, name: p.name } : null;
  };
  if (source.kind === "po") {
    const po = source.po;
    const del = locs.get(po.deliveryLocationId);
    const warehouses = [...locs.values()].filter((l) => l.status === "ACTIVE" && l.type === "WAREHOUSE" && l.id !== po.deliveryLocationId).sort((a, b) => a.name.localeCompare(b.name));
    const locationOptions = [{ id: po.deliveryLocationId as string, name: del?.name ?? "—", kind: del?.type === "SITE" ? ("site" as const) : ("warehouse" as const) }, ...warehouses.map((w) => ({ id: w.id, name: w.name, kind: "warehouse" as const }))];
    return { kind, id, number: po.number, status: po.status, party: parties.get(po.partyId)?.name ?? po.partyName ?? "—", location: del?.name ?? "—", locationId: po.deliveryLocationId, locationOptions, project: project(po.projectId ?? null), lines: ((po.lines ?? []) as DocumentData[]).map((l) => lineOf(l, l.quantity ?? 0, l.acceptedQty ?? 0, pendingOnPoLine(l))) } as unknown as Awaited<ReturnType<Api["receiptSource"]>>;
  }
  const c = source.challan;
  return { kind, id, number: c.number, status: c.status, party: locs.get(c.fromLocationId)?.name ?? "—", location: locs.get(c.toLocationId)?.name ?? "—", locationId: c.toLocationId, locationOptions: [] as { id: string; name: string; kind: "site" | "warehouse" }[], project: project(c.projectId ?? null), lines: ((c.lines ?? []) as DocumentData[]).map((l) => lineOf(l, l.quantity ?? 0, l.receivedQty ?? 0, inTransitOnChallanLine(l))) } as unknown as Awaited<ReturnType<Api["receiptSource"]>>;
};

export const getGrn: Api["getGrn"] = async (actor, id) => {
  requirePermission(actor, "grn.view");
  const orgId = actor.organizationId;
  const grn = await loadGrn(actor, id);
  const [{ status: proof }, names, locs, projects, parties, users] = await Promise.all([receiptProofStatusFs(orgId, grn), itemBrandsById(orgId), locationsById(orgId), projectRefs(orgId), partiesById(orgId), userRefs(orgId)]);
  const [poSnap, chSnap, directSnap] = await Promise.all([grn.poId ? ref(orgId, COL.purchaseOrders, grn.poId).get() : null, grn.challanId ? ref(orgId, COL.challans, grn.challanId).get() : null, grn.directChallanId ? ref(orgId, COL.challans, grn.directChallanId).get() : null]);
  const receiver = can(actor, "grn.create") || can(actor, "grn.post");
  const p = projects(grn.projectId ?? null);
  const loc = locs.get(grn.locationId);
  const party = grn.partyId ? parties.get(grn.partyId) : undefined;
  const lines = ((grn.lines ?? []) as DocumentData[])
    .sort((a, b) => a.lineNo - b.lineNo)
    .map((l) => {
      const ib = names.get(l.itemBrandId);
      const expected = q3(l.expectedQty);
      const received = q3(l.receivedQty);
      return { ...l, grnId: id, expectedQty: expected, receivedQty: received, acceptedQty: q3(l.acceptedQty), damagedQty: q3(l.damagedQty), rejectedQty: q3(l.rejectedQty), billedQty: q3(l.billedQty), shortQty: cmpQty(expected, received) > 0 ? subQty(expected, received) : "0", unitCost: l.unitCost !== null && l.unitCost !== undefined ? Number(dec.rate(l.unitCost)).toFixed(4) : null, itemBrand: { item: { id: ib?.item.id ?? "", code: ib?.item.code ?? "", name: ib?.item.name ?? "Item", unit: ib?.item.unit ?? "" }, brand: { name: ib?.brand.name ?? "" } } };
    });
  return {
    proof,
    grn: {
      ...grn,
      receiptDate: dateReq(grn.receiptDate),
      createdAt: dateReq(grn.createdAt),
      updatedAt: dateReq(grn.updatedAt),
      submittedAt: dateOf(grn.submittedAt),
      postedAt: dateOf(grn.postedAt),
      reversedAt: dateOf(grn.reversedAt),
      latitude: typeof grn.latitude === "number" ? grn.latitude.toFixed(6) : null,
      longitude: typeof grn.longitude === "number" ? grn.longitude.toFixed(6) : null,
      project: p ? { id: p.id, code: p.code, name: p.name } : null,
      location: { id: grn.locationId, name: loc?.name ?? "—" },
      party: party ? { id: party.id, name: party.name } : null,
      po: poSnap?.exists ? { id: poSnap.id, number: poSnap.get("number") } : null,
      challan: chSnap?.exists ? { id: chSnap.id, number: chSnap.get("number") } : null,
      /** Posted by a direct-supply client challan (supplier → client site): its proof is on that challan. */
      directChallan: directSnap?.exists ? { id: directSnap.id, number: directSnap.get("number") as string } : null,
      createdBy: users(grn.createdById) ?? { id: grn.createdById, fullName: "—" },
      submittedBy: users(grn.submittedById),
      postedBy: users(grn.postedById),
      reversedBy: users(grn.reversedById),
      lines,
    },
    can: {
      edit: can(actor, "grn.create") && ["DRAFT", "REJECTED"].includes(grn.status),
      submit: can(actor, "grn.create") && ["DRAFT", "REJECTED"].includes(grn.status),
      post: grn.status === "SUBMITTED" && receiver,
      postBlockedReason: null as string | null,
      reject: grn.status === "SUBMITTED" && receiver,
      cancel: ["DRAFT", "SUBMITTED", "REJECTED"].includes(grn.status) && (can(actor, "grn.post") || grn.createdById === actor.id),
      reverse: grn.status === "POSTED" && isSuperAdmin(actor),
      requestChange: grn.status === "POSTED" && !isSuperAdmin(actor) && receiver,
    },
  } as unknown as Awaited<ReturnType<Api["getGrn"]>>;
};

export const listGrns: Api["listGrns"] = async (actor, raw) => {
  requirePermission(actor, "grn.view");
  const q = grnListQuerySchema.parse(raw ?? {});
  const orgId = actor.organizationId;
  const [snap, visible, projects, locs, users] = await Promise.all([col(orgId, COL.grns).get(), scopeFilter(actor), projectRefs(orgId), locationsById(orgId), userRefs(orgId)]);
  const all = snap.docs.map((d) => ({ ...d.data(), id: d.id }) as Doc).filter((g) => visible(g.projectId) && (!q.projectId || g.projectId === q.projectId));
  const has = (s: unknown) => !!q.q && String(s ?? "").toLowerCase().includes(q.q.toLowerCase());
  const discrepancy = (g: Doc) => ((g.lines ?? []) as DocumentData[]).some((l) => (l.damagedQty ?? 0) > 0 || (l.rejectedQty ?? 0) > 0);
  const rows = all
    .filter((g) => (!q.status || g.status === q.status) && (!q.poId || g.poId === q.poId) && (!q.discrepancy || discrepancy(g)) && (!q.q || has(g.number) || has(g.supplierChallanNo) || has(g.supplierInvoiceNo) || has(g.sourceNumber) || has(g.partyName)))
    .sort((a, b) => String(b.receiptDate).localeCompare(String(a.receiptDate)) || (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0));
  const byStatus: Record<string, number> = {};
  for (const g of all) byStatus[g.status] = (byStatus[g.status] ?? 0) + 1;
  return {
    total: rows.length,
    page: q.page,
    pageSize: q.pageSize,
    query: q,
    rows: rows.slice((q.page - 1) * q.pageSize, q.page * q.pageSize).map((g) => {
      const p = projects(g.projectId ?? null);
      return { ...g, receiptDate: dateReq(g.receiptDate), createdAt: dateReq(g.createdAt), updatedAt: dateReq(g.updatedAt), project: p ? { id: p.id, code: p.code } : null, party: g.partyName ? { name: g.partyName } : null, po: g.poId ? { id: g.poId, number: g.sourceNumber } : null, challan: g.challanId ? { id: g.challanId, number: g.sourceNumber } : null, location: { name: locs.get(g.locationId)?.name ?? "—" }, createdBy: { fullName: users(g.createdById)?.fullName ?? "—" }, _count: { lines: ((g.lines ?? []) as unknown[]).length }, discrepancy: discrepancy(g) };
    }),
    byStatus,
  } as unknown as Awaited<ReturnType<Api["listGrns"]>>;
};

export const grnAccess: Api["grnAccess"] = async (actor, id) => {
  if (!can(actor, "grn.view")) return null;
  const s = await ref(actor.organizationId, COL.grns, id).get();
  if (!s.exists || !(await scopeFilter(actor))(s.get("projectId"))) return null;
  return { projectId: s.get("projectId") ?? null, label: s.get("number"), canView: true, canUpload: can(actor, "grn.create") || can(actor, "grn.post"), locked: ["POSTED", "REVERSED"].includes(s.get("status")) };
};
