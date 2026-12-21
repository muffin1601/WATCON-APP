import "server-only";
import { addressesOf, canDeliver, snapshotFrom, snapshotOfAddress, type AddressSnapshot } from "@/modules/parties/addresses";
import { FieldValue, type DocumentData, type Transaction } from "firebase-admin/firestore";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { lockAttachmentsInTx } from "@/lib/firebase/attachments";

import { auditTx, col, newId, nowTs, ref } from "@/lib/firebase/store";
import { unitRate } from "@/lib/money";
import { DOC_TYPES, fiscalYearOf, formatDocNumber, type DocType } from "@/lib/doc-numbering";
import { COL, ids } from "@/lib/firebase/paths";
import { can, type Actor } from "@/lib/permissions/definitions";
import { toDbDate } from "@/lib/validations/common";
import { parseInput, requirePermission } from "@/modules/commercial/core";
import {
  assertProjectUsableFs,
  assertTransition,
  assertWithinAuthority,
  getCommercialSettingsFs,
  isOpenForReceipt,
  lineBrandIds,
  m2,
  poReceiptStatus,
  dec,
  enc,
  ensureSiteLocationFs,
  idemRef,
  itemBrandsById,
  locationsById,
  partiesById,
  prepareDeliveryRefresh,
  projectRefs,
  q3,
  requiredScopeFilter,
  scopeFilter,
  soAuthorityFs,
  systemLocationsFs,
  writePmDelta,
  type PmDelta,
} from "@/modules/commercial/core.fs";
import { StockPosting } from "@/modules/inventory/engine.fs";
import { startOfToday } from "@/modules/tasks/rules";
import type { Api } from "./challan.types";
import { CHALLAN_TYPE_LABELS, challanListQuerySchema, challanSchema } from "./challan.shared";
import { challanStatusOf } from "./grn.fs";
import { addDelta, assertProofStored, dateOf, dateReq, mergeDeltas, proofFiles, userRefs, type Doc } from "./shared.fs";

/**
 * Delivery challans on Firestore — same rules as challan.ts.
 *  Internal (ISSUE_TO_SITE, SITE_TO_SITE, RETURN_TO_STORE): dispatch moves source → IN TRANSIT (the issue
 *    for a project consumes that project's reservation; another project's reserved stock is refused by the
 *    engine); the destination's receipt (GRN) moves transit → destination; leftovers are closed by
 *    returning them to the source or writing them off (owner).
 *  External (RETURN_TO_SUPPLIER, CLIENT_DELIVERY): dispatch deducts stock; delivery is confirmed with proof.
 *  Direct from supplier (CLIENT_DELIVERY + `direct`): the supplier ships straight to the client's site. Dispatch
 *    needs the supplier's delivery challan / invoice on the challan and, in ONE transaction, posts a receipt
 *    (GRN, `directChallanId`) against the PO into the "Direct supply" location and delivers it to the client from
 *    there (balance stays zero). Supplier bills match that receipt as usual; the SO counts the delivery.
 * A site issue must stay within the confirmed Sales Order (drafts count). Each leg posts once
 * (deterministic idempotency keys); a repeated tap with the same clientKey returns the same challan.
 *
 * Project-material counters (`projectMaterial`) for the DESTINATION project of a site challan:
 *   create draft → challan.draft += q · cancel → draft −= q · dispatch → draft −= q, sent += q, traced[soLine] += q
 *   receipt (GRN) → received / damaged · close discrepancy → writtenOff += left.
 */

const INTERNAL = ["ISSUE_TO_SITE", "SITE_TO_SITE", "RETURN_TO_STORE"];

/**
 * Two-phase document number (same rules as store.allocateDocNumber): READ the series + counter now,
 * WRITE the increment later — so a challan can be created AND dispatched in one transaction
 * (the dispatch still has reads to do after the number is known).
 */
async function prepareDocNumber(tx: Transaction, orgId: string, docType: DocType, docDate: Date): Promise<{ number: string; write: () => void }> {
  const settings = await tx.get(ref(orgId, COL.settings, "org"));
  const series = (settings.get(`series.${docType}`) ?? null) as { prefix?: string; width?: number; includeFiscalYear?: boolean } | null;
  const yearly = series?.includeFiscalYear ?? true;
  const fy = yearly ? fiscalYearOf(docDate) : "ALL";
  const counterRef = ref(orgId, COL.counters, ids.counter(docType, fy));
  const value = (((await tx.get(counterRef)).get("value") as number | undefined) ?? 0) + 1;
  return { number: formatDocNumber(series?.prefix ?? DOC_TYPES[docType].prefix, yearly ? fy : null, value, series?.width ?? 4), write: () => tx.set(counterRef, { kind: "document", docType, fiscalYear: fy, value, updatedAt: nowTs() }, { merge: true }) };
}
type ChallanData = ReturnType<typeof challanSchema.parse>;

/** Quantity still to be received on a PO line (stored integers). */
const pendingOnPo = (l: DocumentData) => Math.max(0, (l.quantity ?? 0) - (l.acceptedQty ?? 0));

/** A direct-supply PO: open for receipt, and for the delivery's project (or a general PO). */
async function assertDirectPo(orgId: string, po: DocumentData, projectId: string | null) {
  const settings = await getCommercialSettingsFs(orgId);
  if (!isOpenForReceipt(po.status, settings.allowReceiptOnUnapprovedPo)) throw new ValidationError(`${po.number} is ${String(po.status).toLowerCase().replace(/_/g, " ")}; material can only be received against approved, open purchase orders.`, { poId: "PO not open." });
  if (po.projectId && projectId && po.projectId !== projectId) throw new ValidationError(`${po.number} belongs to another project.`, { poId: "PO of another project." });
}

/** Supplier's delivery document on a direct challan (needed to dispatch: it is the receipt's proof). */
async function supplierProof(tx: Transaction | null, orgId: string, challanId: string) {
  return (await proofFiles(tx, orgId, "challan", challanId)).filter((f) => ["DELIVERY_CHALLAN", "SUPPLIER_INVOICE"].includes(f.category));
}

/** Validation that needs no transaction (locations / parties are cached masters). */
async function validateStatic(actor: Actor, d: ChallanData) {
  const orgId = actor.organizationId;
  if (d.direct) {
    if (d.type !== "CLIENT_DELIVERY") throw new ValidationError("Only a client delivery can come directly from the supplier.");
    if (!d.poId) throw new ValidationError("Choose the supplier's purchase order for this direct delivery.", { poId: "Choose the PO." });
    d.fromLocationId = (await systemLocationsFs(orgId)).DIRECT;
  }
  if (!d.fromLocationId) throw new ValidationError("Choose where the material is dispatched from.", { fromLocationId: "Required." });
  const [locs, parties] = await Promise.all([locationsById(orgId), partiesById(orgId)]);
  const from = locs.get(d.fromLocationId);
  if (!from || from.status !== "ACTIVE" || (!d.direct && !["WAREHOUSE", "SITE"].includes(from.type))) throw new ValidationError("Choose an active warehouse or site to dispatch from.", { fromLocationId: "Invalid source." });
  const toRaw = d.toLocationId ? locs.get(d.toLocationId) : undefined;
  const to = toRaw && toRaw.status === "ACTIVE" ? toRaw : null;
  let projectId = d.projectId;
  let partyId: string | null = null;
  switch (d.type) {
    case "ISSUE_TO_SITE":
      if (from.type !== "WAREHOUSE") throw new ValidationError("Material issues go from a warehouse.", { fromLocationId: "Choose a warehouse." });
      if (!to && !projectId) throw new ValidationError("Choose the destination site.", { toLocationId: "Required." });
      break;
    case "SITE_TO_SITE":
      if (from.type !== "SITE") throw new ValidationError("Choose the source site.", { fromLocationId: "Choose a site." });
      if (!to && !projectId) throw new ValidationError("Choose the destination site.", { toLocationId: "Required." });
      break;
    case "RETURN_TO_STORE":
      if (from.type !== "SITE") throw new ValidationError("Returns to store start at a site.", { fromLocationId: "Choose a site." });
      if (!to || to.type !== "WAREHOUSE") throw new ValidationError("Choose the receiving warehouse.", { toLocationId: "Choose a warehouse." });
      projectId = from.projectId;
      break;
    case "RETURN_TO_SUPPLIER":
    case "CLIENT_DELIVERY": {
      const party = d.partyId ? parties.get(d.partyId) : undefined;
      if (!party || (d.type === "RETURN_TO_SUPPLIER" ? !party.isSupplier : !party.isClient)) throw new ValidationError(d.type === "RETURN_TO_SUPPLIER" ? "Choose the supplier." : "Choose the client.", { partyId: "Required." });
      partyId = party.id;
      projectId = projectId ?? from.projectId;
      break;
    }
  }
  let toLocationId: string | null = null;
  if (d.type === "ISSUE_TO_SITE" || d.type === "SITE_TO_SITE") {
    if (to) {
      if (to.type !== "SITE" || !to.projectId) throw new ValidationError("Destination must be a project site store.", { toLocationId: "Choose a site." });
      projectId = to.projectId;
      toLocationId = to.id;
    } else toLocationId = await ensureSiteLocationFs(orgId, projectId!);
    if (toLocationId === from.id) throw new ValidationError("Source and destination are the same.", { toLocationId: "Same as source." });
  } else if (d.type === "RETURN_TO_STORE") toLocationId = to!.id;
  const names = await itemBrandsById(orgId);
  d.lines.forEach((l, i) => {
    if (!names.has(l.itemBrandId)) throw new ValidationError("Item–brand not found.", { [`lines.${i}.itemBrandId`]: "Not found." });
  });
  if (d.type === "CLIENT_DELIVERY" && !d.soId) throw new ValidationError("Client deliveries must be made against the project's approved sales order.", { soId: "Choose the sales order." });
  const toProjectId = toLocationId ? ((await locationsById(orgId)).get(toLocationId)?.projectId ?? null) : null;
  return { projectId, partyId, toLocationId, toProjectId, names, parties };
}

/**
 * READ + validate phase of creating a draft inside the caller's transaction (SO / PO lines, Sales-Order
 * authority). Returns the WRITE phase (creates the doc + counters + audit) and the new challan doc.
 */
async function prepareCreate(tx: Transaction, actor: Actor, d: ChallanData, v: Awaited<ReturnType<typeof validateStatic>>, extra: { clientKey?: string | null }): Promise<{ id: string; doc: DocumentData; write: () => void }> {
  const orgId = actor.organizationId;
  let { projectId, partyId } = v;
  // Client deliveries: the order's ship-to (consignee) and bill-to, frozen on the challan.
  let addresses: { shipTo: AddressSnapshot | null; billTo: AddressSnapshot | null } = { shipTo: null, billTo: null };
  if (d.soId) {
    const so = (await tx.get(ref(orgId, COL.salesOrders, d.soId))).data();
    if (!so || !["APPROVED", "PARTIALLY_FULFILLED"].includes(so.status)) throw new ValidationError("Deliveries can only be made against an approved sales order.", { soId: "Not approved." });
    if (d.projectId && so.projectId !== d.projectId) throw new ValidationError("The sales order belongs to a different project.", { soId: "Different project." });
    const soLines = (so.lines ?? []) as DocumentData[];
    // Any brand allowed on a sales order line may be delivered against it.
    const allows = (x: DocumentData, ib: string) => lineBrandIds(x).includes(ib);
    d.lines.forEach((l, i) => {
      if (!soLines.some((x) => allows(x, l.itemBrandId))) throw new ValidationError("This material (in this brand) is not on the sales order.", { [`lines.${i}.itemBrandId`]: "Not on the sales order." });
      if (l.soLineId && !soLines.some((x) => x.id === l.soLineId && allows(x, l.itemBrandId))) throw new ValidationError("Line does not match the sales order (item or brand not allowed on that line).", { [`lines.${i}.soLineId`]: "Mismatch." });
      if (!l.soLineId) l.soLineId = soLines.find((x) => allows(x, l.itemBrandId))?.id ?? null;
    });
    partyId = so.partyId;
    projectId = so.projectId;
    addresses = { shipTo: snapshotFrom(so.shipTo), billTo: snapshotFrom(so.billTo) };
    if (d.shipToAddressId) {
      // Ship to another delivery address of this client's book (e.g. a different site) instead of the order's own.
      const book = addressesOf((await tx.get(ref(orgId, COL.parties, so.partyId))).data()?.addresses);
      const a = book.find((x) => x.id === d.shipToAddressId);
      if (!a) throw new ValidationError("That address is not in this client's address book.", { shipToAddressId: "Not this client's address." });
      if (a.status !== "ACTIVE") throw new ValidationError(`The address "${a.label}" is inactive.`, { shipToAddressId: "Inactive address." });
      if (!canDeliver(a)) throw new ValidationError(`"${a.label}" is a billing-only address and cannot be delivered to.`, { shipToAddressId: "Billing-only address." });
      addresses = { ...addresses, shipTo: snapshotOfAddress(a) };
    }
  } else if (d.lines.some((l) => l.soLineId)) {
    // Site issue traced to sales-order lines: each must be the same material on an order of this project.
    const sos = d.projectId ? await tx.get(col(orgId, COL.salesOrders).where("projectId", "==", d.projectId)) : null;
    const all = (sos?.docs ?? []).flatMap((s) => ((s.get("lines") ?? []) as DocumentData[]).map((l) => l));
    d.lines.forEach((l, i) => {
      if (!l.soLineId) return;
      const x = all.find((s) => s.id === l.soLineId);
      if (!x || !lineBrandIds(x).includes(l.itemBrandId)) throw new ValidationError("Line does not match a sales order of this project (item or brand not allowed on that line).", { [`lines.${i}.soLineId`]: "Mismatch." });
    });
  }
  let supplier: { id: string; name: string | null } | null = null;
  if (d.direct) {
    const po = (await tx.get(ref(orgId, COL.purchaseOrders, d.poId!))).data();
    if (!po) throw new ValidationError("Purchase order not found.", { poId: "Not found." });
    await assertDirectPo(orgId, po, projectId);
    const poLines = (po.lines ?? []) as DocumentData[];
    d.lines.forEach((l, i) => {
      const pl = l.poLineId ? poLines.find((x) => x.id === l.poLineId && x.itemBrandId === l.itemBrandId) : poLines.find((x) => x.itemBrandId === l.itemBrandId && pendingOnPo(x) > 0) ?? poLines.find((x) => x.itemBrandId === l.itemBrandId);
      if (!pl) throw new ValidationError(`This material (in this brand) is not on ${po.number}.`, { [`lines.${i}.itemBrandId`]: "Not on the PO." });
      if (enc.qty(l.quantity) > pendingOnPo(pl)) throw new ValidationError(`Line ${i + 1}: only ${dec.qty(pendingOnPo(pl))} is still to be received on ${po.number}.`, { [`lines.${i}.quantity`]: `Max ${dec.qty(pendingOnPo(pl))}.` });
      l.poLineId = pl.id;
    });
    supplier = { id: po.partyId as string, name: v.parties.get(po.partyId)?.name ?? null };
  } else if (d.poId) {
    const po = (await tx.get(ref(orgId, COL.purchaseOrders, d.poId))).data();
    if (!po || po.partyId !== partyId) throw new ValidationError("The PO must be with the same supplier.", { poId: "Mismatch." });
    const poLines = (po.lines ?? []) as DocumentData[];
    d.lines.forEach((l, i) => {
      if (l.poLineId && !poLines.some((x) => x.id === l.poLineId && x.itemBrandId === l.itemBrandId)) throw new ValidationError("Line does not match the PO.", { [`lines.${i}.poLineId`]: "Mismatch." });
      if (!l.poLineId) l.poLineId = poLines.find((x) => x.itemBrandId === l.itemBrandId)?.id ?? null;
    });
  }
  // Project material follows the confirmed Sales Order: only its items, never above its quantities.
  if (d.type === "ISSUE_TO_SITE" && projectId) {
    const wanted = new Map<string, bigint>();
    for (const l of d.lines) wanted.set(l.itemBrandId, (wanted.get(l.itemBrandId) ?? BigInt(0)) + BigInt(enc.qty(l.quantity)));
    const auth = await soAuthorityFs(tx, orgId, projectId, [...wanted.keys()], v.names);
    assertWithinAuthority(auth, wanted);
  }
  const { number, write: writeNumber } = await prepareDocNumber(tx, orgId, "DC", toDbDate(d.dispatchDate)!);
  const id = newId();
  const now = nowTs();
  const projects = await projectRefs(orgId);
  const doc = {
    organizationId: orgId,
    number,
    type: d.type,
    projectId,
    projectCode: projects(projectId)?.code ?? null,
    fromLocationId: d.fromLocationId,
    toLocationId: v.toLocationId,
    toProjectId: v.toProjectId,
    partyId,
    partyName: partyId ? (v.parties.get(partyId)?.name ?? null) : null,
    poId: d.poId,
    soId: d.soId,
    ...(d.type === "CLIENT_DELIVERY" ? addresses : {}),
    direct: !!d.direct,
    supplierId: supplier?.id ?? null,
    supplierName: supplier?.name ?? null,
    directGrnId: null,
    dispatchDate: d.dispatchDate,
    expectedDate: d.expectedDate,
    deliveredDate: null,
    vehicleNo: d.vehicleNo,
    transporter: d.transporter,
    lrNumber: d.lrNumber,
    driverName: d.driverName,
    driverPhone: d.driverPhone,
    senderName: d.senderName,
    receiverName: d.receiverName,
    remarks: d.remarks,
    status: "DRAFT",
    statusNote: null,
    version: 1,
    createdById: actor.id,
    dispatchedById: null,
    dispatchedAt: null,
    clientKey: extra.clientKey ?? null,
    createdAt: now,
    updatedAt: now,
    lines: d.lines.map((l, i) => ({ id: newId(), lineNo: i + 1, itemBrandId: l.itemBrandId, itemId: v.names.get(l.itemBrandId)!.itemId, quantity: enc.qty(l.quantity), receivedQty: 0, damagedQty: 0, writtenOffQty: 0, poLineId: l.poLineId ?? null, soLineId: l.soLineId ?? null, remarks: l.remarks ?? null })),
  };
  return {
    id,
    doc,
    write: () => {
      writeNumber();
      tx.create(ref(orgId, COL.challans, id), doc);
      if (v.toProjectId && INTERNAL.includes(d.type)) for (const l of doc.lines) writePmDelta(tx, orgId, v.toProjectId, l.itemBrandId, { challan: { draft: l.quantity } });
      if (extra.clientKey) tx.create(idemRef(orgId, "challan", extra.clientKey), { kind: "challan", id, number, createdAt: now });
      auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "challan.created", entityType: "challan", entityId: id, projectId, summary: `Created ${CHALLAN_TYPE_LABELS[d.type].toLowerCase()} challan ${number} (${d.lines.length} lines)` });
    },
  };
}

/**
 * READ phase of the receipt half of a direct-supply dispatch: the supplier's delivery document (proof), the PO
 * (locked; over-receipt re-checked with the receipt tolerance) and the receipt number. `receive` queues each line's
 * stock IN and PO counters; `write` creates the POSTED receipt, updates the PO and locks the proof.
 */
async function prepareDirectReceipt(tx: Transaction, actor: Actor, c: Doc) {
  const orgId = actor.organizationId;
  const files = await supplierProof(tx, orgId, c.id);
  if (!files.length) throw new ValidationError("Upload the supplier's delivery challan or invoice on this challan first: it is the proof of the receipt against the PO.", { proof: "Supplier's delivery challan / invoice required." });
  const poSnap = await tx.get(ref(orgId, COL.purchaseOrders, c.poId));
  const po = poSnap.data();
  if (!po) throw new ValidationError("The purchase order of this challan no longer exists.");
  await assertDirectPo(orgId, po, c.projectId ?? null);
  const settings = await getCommercialSettingsFs(orgId);
  const tolerance = enc.pct(settings.receiptTolerancePct);
  const poLines = ((po.lines ?? []) as DocumentData[]).map((l) => ({ ...l }));
  const today = startOfToday();
  const receiptDate = (c.dispatchDate as string | null) ?? today.toISOString().slice(0, 10);
  const { number, write: writeNumber } = await prepareDocNumber(tx, orgId, "GRN", toDbDate(receiptDate)!);
  const grnId = newId();
  const grnLines: DocumentData[] = [];
  const now = nowTs();
  return {
    grnId,
    receive(l: DocumentData, stock: StockPosting, base: { itemBrandId: string; projectId: string | null; txnDate: Date; quantity: string }) {
      const pl = poLines.find((x) => x.id === l.poLineId);
      if (!pl || pl.itemBrandId !== l.itemBrandId) throw new ValidationError(`Line ${l.lineNo}: the PO line no longer matches this material.`);
      const allowed = (pl.quantity ?? 0) + Math.round(((pl.quantity ?? 0) * tolerance) / 10000);
      const expected = pendingOnPo(pl);
      if ((pl.acceptedQty ?? 0) + (l.quantity ?? 0) > allowed) throw new ValidationError(`Line ${l.lineNo}: ${q3(l.quantity)} is more than is still to be received on ${po.number} (${dec.qty(expected)}). Another receipt may have been posted first — edit this challan.`, { [`lines.${l.lineNo - 1}.quantity`]: `Max ${dec.qty(expected)}.` });
      pl.receivedQty = (pl.receivedQty ?? 0) + (l.quantity ?? 0);
      pl.acceptedQty = (pl.acceptedQty ?? 0) + (l.quantity ?? 0);
      const unitCost = unitRate(m2(pl.taxable), q3(pl.quantity));
      const lineId = newId();
      // Expected = what this challan delivers: what is left on the PO stays open there, it is not a shortage.
      grnLines.push({ id: lineId, lineNo: grnLines.length + 1, poLineId: pl.id, challanLineId: l.id, itemBrandId: l.itemBrandId, itemId: l.itemId ?? pl.itemId ?? null, expectedQty: l.quantity, receivedQty: l.quantity, acceptedQty: l.quantity, damagedQty: 0, rejectedQty: 0, unitCost: enc.rate(unitCost), billedQty: 0, remarks: null });
      stock.move({ ...base, locationId: c.fromLocationId, type: "RECEIPT", direction: "IN", reference: `${number} / ${po.number}`, unitCost, idempotencyKey: `grn:${grnId}:${lineId}`, sourceType: "grn", sourceId: grnId });
    },
    write() {
      writeNumber();
      const status = poReceiptStatus({ ...po, lines: poLines });
      tx.update(poSnap.ref, { lines: poLines, status, ...(status !== po.status ? { version: FieldValue.increment(1) } : {}), updatedAt: now });
      tx.create(ref(orgId, COL.grns, grnId), {
        organizationId: orgId,
        number,
        poId: c.poId,
        challanId: null,
        /** Posted by a direct-supply client challan (supplier → client site); reversed only through that challan. */
        directChallanId: c.id,
        projectId: c.projectId ?? null,
        projectCode: c.projectCode ?? null,
        locationId: c.fromLocationId,
        partyId: po.partyId,
        partyName: c.supplierName ?? null,
        sourceNumber: po.number,
        receiptDate,
        supplierChallanNo: null,
        supplierInvoiceNo: null,
        vehicleNo: c.vehicleNo ?? null,
        receivedByName: c.receiverName ?? null,
        remarks: `Delivered by the supplier directly to the client's site on challan ${c.number}.`,
        latitude: null,
        longitude: null,
        clientKey: null,
        status: "POSTED",
        statusNote: null,
        version: 1,
        createdById: actor.id,
        submittedById: actor.id,
        submittedAt: now,
        postedById: actor.id,
        postedAt: now,
        reversedById: null,
        reversedAt: null,
        createdAt: now,
        updatedAt: now,
        lines: grnLines,
      });
      lockAttachmentsInTx(tx, orgId, files.map((f) => f.id));
      auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "grn.posted", entityType: "grn", entityId: grnId, projectId: c.projectId ?? null, summary: `Posted receipt ${number} against ${po.number}: direct supply to the client's site on challan ${c.number}` });
    },
  };
}

/**
 * READ phase of dispatch for a challan doc (draft read in this tx, or created in this tx). Queues stock
 * legs, reads PO / SO lines, prepares the engine + delivery refresh; returns the WRITE phase.
 */
async function prepareDispatch(tx: Transaction, actor: Actor, c: Doc, opts: { createdNow?: boolean } = {}): Promise<() => void> {
  const orgId = actor.organizationId;
  const today = startOfToday();
  const sys = await systemLocationsFs(orgId);
  const internal = INTERNAL.includes(c.type);
  const stock = new StockPosting(tx, orgId, actor.id, today);
  const docDeltas = new Map<string, PmDelta>();
  const writes: (() => void)[] = [];
  const now = nowTs();
  const lines = (c.lines ?? []) as DocumentData[];
  let po: { ref: FirebaseFirestore.DocumentReference; lines: DocumentData[] } | null = null;
  let so: DocumentData | null = null;
  const direct = c.direct ? await prepareDirectReceipt(tx, actor, c) : null;
  if (!internal) {
    const poIds = [...new Set(lines.map((l) => l.poLineId).filter(Boolean))];
    if (poIds.length && c.poId && !c.direct) {
      const s = await tx.get(ref(orgId, COL.purchaseOrders, c.poId));
      po = { ref: s.ref, lines: ((s.get("lines") ?? []) as DocumentData[]).map((l) => ({ ...l })) };
    }
    if (c.soId) so = (await tx.get(ref(orgId, COL.salesOrders, c.soId))).data() ?? null;
  }
  for (const l of lines) {
    const base = { itemBrandId: l.itemBrandId, projectId: c.projectId ?? null, txnDate: today, quantity: q3(l.quantity), reference: c.number, sourceType: "challan", sourceId: c.id };
    if (internal) {
      stock.move({ ...base, locationId: c.fromLocationId, type: "TRANSFER_OUT", direction: "OUT", idempotencyKey: `challan:${c.id}:${l.id}:out` });
      stock.move({ ...base, locationId: sys.TRANSIT, type: "TRANSFER_IN", direction: "IN", idempotencyKey: `challan:${c.id}:${l.id}:transit` });
      if (c.toProjectId) addDelta(docDeltas, c.toProjectId, l.itemBrandId, { challan: { draft: -(l.quantity ?? 0), sent: l.quantity ?? 0 }, traced: l.soLineId ? { [l.soLineId]: l.quantity ?? 0 } : {} });
    } else {
      // Direct supply: received against the PO into the "Direct supply" location first, then delivered from it.
      if (direct) direct.receive(l, stock, base);
      stock.move({ ...base, locationId: c.fromLocationId, type: c.type === "RETURN_TO_SUPPLIER" ? "RETURN_TO_SUPPLIER" : "CLIENT_DELIVERY", direction: "OUT", idempotencyKey: `challan:${c.id}:${l.id}:out` });
      if (l.poLineId && po) {
        const pl = po.lines.find((x) => x.id === l.poLineId);
        if (!pl) throw new ValidationError(`Line ${l.lineNo}: the PO line no longer exists.`);
        if ((pl.returnedQty ?? 0) + (l.quantity ?? 0) > (pl.acceptedQty ?? 0)) throw new ValidationError(`Line ${l.lineNo}: returning more than was accepted on the PO line.`);
        pl.returnedQty = (pl.returnedQty ?? 0) + (l.quantity ?? 0);
      }
      if (l.soLineId && so) {
        const sl = ((so.lines ?? []) as DocumentData[]).find((x) => x.id === l.soLineId);
        const net = (sl?.deliveredQty ?? 0) - (sl?.returnedQty ?? 0);
        if (sl && net + (l.quantity ?? 0) > (sl.quantity ?? 0)) throw new ValidationError(`Line ${l.lineNo}: delivery exceeds the sales-order quantity (${q3(sl.quantity)}, delivered ${dec.qty(net)}).`);
      }
    }
  }
  if (po) writes.push(() => tx.update(po!.ref, { lines: po!.lines, updatedAt: now }));
  if (direct) writes.push(direct.write);
  await stock.prepare();
  const locs = await locationsById(orgId);
  const projectIds = [c.projectId ?? null, so?.projectId ?? null, c.toProjectId ?? null, locs.get(c.fromLocationId)?.projectId ?? null];
  const commitDelivery = await prepareDeliveryRefresh(tx, orgId, actor.id, projectIds, mergeDeltas(stock.flows, docDeltas));
  return () => {
    if (opts.createdNow) tx.update(ref(orgId, COL.challans, c.id), { status: "DISPATCHED", dispatchedById: actor.id, dispatchedAt: now, dispatchDate: c.dispatchDate ?? today.toISOString().slice(0, 10), version: FieldValue.increment(1), updatedAt: now });
    else tx.update(ref(orgId, COL.challans, c.id), { status: "DISPATCHED", dispatchedById: actor.id, dispatchedAt: now, dispatchDate: c.dispatchDate ?? today.toISOString().slice(0, 10), ...(direct ? { directGrnId: direct.grnId } : {}), version: FieldValue.increment(1), updatedAt: now });
    for (const w of writes) w();
    for (const [k, d] of docDeltas) {
      const [p, ib] = k.split("__") as [string, string];
      writePmDelta(tx, orgId, p, ib, d);
    }
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "challan.dispatched", entityType: "challan", entityId: c.id, projectId: c.projectId ?? null, summary: `Dispatched challan ${c.number}${internal ? " (stock now in transit)" : ""}` });
    stock.commit();
    commitDelivery();
  };
}

export const createChallan: Api["createChallan"] = async (actor, input) => {
  requirePermission(actor, "stock.transfer");
  const d = parseInput(challanSchema, input);
  if (d.projectId) await assertProjectUsableFs(actor, d.projectId);
  const v = await validateStatic(actor, d);
  if (v.projectId && v.projectId !== d.projectId) await assertProjectUsableFs(actor, v.projectId);
  const created = await adminDb().runTransaction(async (tx) => {
    const p = await prepareCreate(tx, actor, d, v, {});
    p.write();
    return { id: p.id, ...p.doc };
  });
  return created as unknown as Awaited<ReturnType<Api["createChallan"]>>;
};

/** "Issue material to site": create (and optionally dispatch) in ONE transaction; same clientKey → same challan. */
export async function createAndMaybeDispatch(actor: Actor, d: ChallanData, opts: { clientKey: string; dispatch: boolean }) {
  const orgId = actor.organizationId;
  const v = await validateStatic(actor, d);
  return adminDb().runTransaction(async (tx) => {
    const idem = await tx.get(idemRef(orgId, "challan", opts.clientKey));
    if (idem.exists) {
      const s = await tx.get(ref(orgId, COL.challans, idem.get("id")));
      return { id: s.id, number: s.get("number") as string, status: s.get("status") as string, duplicate: true };
    }
    const p = await prepareCreate(tx, actor, d, v, { clientKey: opts.clientKey });
    // Dispatching a challan created in this transaction: its draft counter is added and moved to "sent" at once.
    const commitDispatch = opts.dispatch ? await prepareDispatch(tx, actor, { ...p.doc, id: p.id }, { createdNow: true }) : null;
    p.write();
    commitDispatch?.();
    return { id: p.id, number: p.doc.number as string, status: opts.dispatch ? "DISPATCHED" : "DRAFT", duplicate: false };
  });
}

async function loadChallan(actor: Actor, id: string): Promise<Doc> {
  const s = await ref(actor.organizationId, COL.challans, id).get();
  if (!s.exists || !(await scopeFilter(actor))(s.get("projectId"))) throw new NotFoundError("Challan");
  return { ...s.data()!, id: s.id };
}

/**
 * Signed challan / proof of delivery uploaded on the challan. On a direct challan the supplier's delivery challan is
 * also uploaded (as the receipt proof), so only the client's signed challan counts there.
 */
async function deliveryProof(tx: Transaction | null, orgId: string, challanId: string, direct = false) {
  return (await proofFiles(tx, orgId, "challan", challanId)).filter((f) => (direct ? ["SIGNED_CHALLAN"] : ["SIGNED_CHALLAN", "DELIVERY_CHALLAN"]).includes(f.category));
}

export const challanAction: Api["challanAction"] = async (actor, id, action, opts) => {
  requirePermission(actor, "stock.transfer");
  const orgId = actor.organizationId;
  const c = await loadChallan(actor, id);
  if (c.projectId) await assertProjectUsableFs(actor, c.projectId);
  const read = async (tx: Transaction, from: string[]) => {
    const snap = await tx.get(ref(orgId, COL.challans, id));
    assertTransition(snap.data(), from, opts.version, "challan");
    return { ...snap.data()!, id } as Doc;
  };
  if (action === "dispatch") {
    await adminDb().runTransaction(async (tx) => {
      const fresh = await read(tx, ["DRAFT"]);
      (await prepareDispatch(tx, actor, fresh))();
    });
    return;
  }
  if (action === "cancel") {
    if (!opts.note) throw new ValidationError("Give a reason.", { note: "Reason is required." });
    await adminDb().runTransaction(async (tx) => {
      const fresh = await read(tx, ["DRAFT"]);
      tx.update(ref(orgId, COL.challans, id), { status: "CANCELLED", statusNote: opts.note, version: FieldValue.increment(1), updatedAt: nowTs() });
      if (fresh.toProjectId && INTERNAL.includes(fresh.type)) for (const l of (fresh.lines ?? []) as DocumentData[]) writePmDelta(tx, orgId, fresh.toProjectId, l.itemBrandId, { challan: { draft: -(l.quantity ?? 0) } });
      auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "challan.cancelled", entityType: "challan", entityId: id, projectId: c.projectId ?? null, summary: `Cancelled challan ${c.number} – ${opts.note}` });
    });
    return;
  }
  if (action === "deliver") {
    if (INTERNAL.includes(c.type)) throw new ValidationError("Internal transfers are received with a site receipt (GRN) at the destination.");
    // The signed challan / POD must exist in Cloud Storage under this challan (the transaction re-checks the metadata).
    if (c.type === "CLIENT_DELIVERY") await assertProofStored(orgId, "challan", id, await deliveryProof(null, orgId, id, !!c.direct));
    await adminDb().runTransaction(async (tx) => {
      await read(tx, ["DISPATCHED"]);
      // A client delivery is confirmed only with proof (signed challan / POD), re-checked in the transaction.
      const proof = c.type === "CLIENT_DELIVERY" ? await deliveryProof(tx, orgId, id, !!c.direct) : [];
      if (c.type === "CLIENT_DELIVERY" && !proof.length) throw new ValidationError(c.direct ? "Upload the challan signed by the client at site first, then confirm the delivery." : "Upload the signed challan or proof of delivery first, then confirm the delivery.", { proof: "Signed challan / POD required." });
      tx.update(ref(orgId, COL.challans, id), { status: "DELIVERED", deliveredDate: opts.deliveredDate || startOfToday().toISOString().slice(0, 10), receiverName: opts.receiverName ?? c.receiverName ?? null, statusNote: opts.note ?? null, version: FieldValue.increment(1), updatedAt: nowTs() });
      lockAttachmentsInTx(tx, orgId, proof.map((f) => f.id));
      auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "challan.delivered", entityType: "challan", entityId: id, projectId: c.projectId ?? null, summary: `Confirmed delivery of challan ${c.number}${opts.receiverName ? ` (received by ${opts.receiverName})` : ""}` });
    });
    return;
  }
  // close_discrepancy: whatever is still in transit is returned to the source or written off.
  if (!INTERNAL.includes(c.type)) throw new ValidationError("Only internal transfers have an in-transit balance.");
  if (!opts.note) throw new ValidationError("Explain the discrepancy.", { note: "Reason is required." });
  const resolution = opts.resolution ?? "WRITE_OFF";
  if (resolution === "WRITE_OFF" && !can(actor, "stock.adjust")) throw new ValidationError("Writing off stock needs the Stock adjustments permission. Choose “Return to source” or ask an authorised user.");
  const today = startOfToday();
  const sys = await systemLocationsFs(orgId);
  await adminDb().runTransaction(async (tx) => {
    const fresh = await read(tx, ["DISPATCHED", "PARTIALLY_RECEIVED"]);
    const stock = new StockPosting(tx, orgId, actor.id, today);
    const docDeltas = new Map<string, PmDelta>();
    const lines = ((fresh.lines ?? []) as DocumentData[]).map((l) => ({ ...l }));
    for (const l of lines) {
      const left = (l.quantity ?? 0) - (l.receivedQty ?? 0) - (l.writtenOffQty ?? 0);
      if (left <= 0) continue;
      const base = { itemBrandId: l.itemBrandId, projectId: fresh.projectId ?? null, txnDate: today, quantity: dec.qty(left), reference: fresh.number, reason: opts.note, sourceType: "challan", sourceId: id };
      if (resolution === "RETURN") {
        stock.move({ ...base, locationId: sys.TRANSIT, type: "TRANSFER_OUT", direction: "OUT", idempotencyKey: `challan:${id}:${l.id}:ret-out` });
        stock.move({ ...base, locationId: fresh.fromLocationId, type: "TRANSFER_IN", direction: "IN", idempotencyKey: `challan:${id}:${l.id}:ret-in` });
      } else {
        stock.move({ ...base, locationId: sys.TRANSIT, type: "WRITE_OFF", direction: "OUT", idempotencyKey: `challan:${id}:${l.id}:writeoff` });
      }
      l.writtenOffQty = (l.writtenOffQty ?? 0) + left;
      if (fresh.toProjectId) addDelta(docDeltas, fresh.toProjectId, l.itemBrandId, { challan: { writtenOff: left } });
    }
    await stock.prepare();
    const locs = await locationsById(orgId);
    const commitDelivery = await prepareDeliveryRefresh(tx, orgId, actor.id, [fresh.projectId ?? null, fresh.toProjectId ?? null, locs.get(fresh.fromLocationId)?.projectId ?? null], mergeDeltas(stock.flows, docDeltas));
    tx.update(ref(orgId, COL.challans, id), { lines, status: "CLOSED", statusNote: `${resolution === "RETURN" ? "Returned to source" : "Written off"}: ${opts.note}`, version: FieldValue.increment(1), updatedAt: nowTs() });
    for (const [k, d] of docDeltas) {
      const [p, ib] = k.split("__") as [string, string];
      writePmDelta(tx, orgId, p, ib, d);
    }
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "challan.discrepancy_closed", entityType: "challan", entityId: id, projectId: fresh.projectId ?? null, summary: `Closed transit discrepancy on ${fresh.number} (${resolution === "RETURN" ? "returned to source" : "written off"}) – ${opts.note}` });
    stock.commit();
    commitDelivery();
  });
};

export const getChallan: Api["getChallan"] = async (actor, id) => {
  requirePermission(actor, "grn.view");
  const orgId = actor.organizationId;
  const c = await loadChallan(actor, id);
  const [names, locs, projects, parties, users, grns, poSnap, soSnap, directGrnSnap] = await Promise.all([
    itemBrandsById(orgId),
    locationsById(orgId),
    projectRefs(orgId),
    partiesById(orgId),
    userRefs(orgId),
    col(orgId, COL.grns).where("challanId", "==", id).get(),
    c.poId ? ref(orgId, COL.purchaseOrders, c.poId).get() : null,
    c.soId ? ref(orgId, COL.salesOrders, c.soId).get() : null,
    c.directGrnId ? ref(orgId, COL.grns, c.directGrnId).get() : null,
  ]);
  const internal = INTERNAL.includes(c.type);
  const lines = ((c.lines ?? []) as DocumentData[])
    .sort((a, b) => a.lineNo - b.lineNo)
    .map((l) => {
      const ib = names.get(l.itemBrandId);
      return { ...l, challanId: id, quantity: q3(l.quantity), receivedQty: q3(l.receivedQty), damagedQty: q3(l.damagedQty), writtenOffQty: q3(l.writtenOffQty), inTransit: dec.qty((l.quantity ?? 0) - (l.receivedQty ?? 0) - (l.writtenOffQty ?? 0)), itemBrand: { item: { id: ib?.item.id ?? "", code: ib?.item.code ?? "", name: ib?.item.name ?? "Item", unit: ib?.item.unit ?? "", hsnCode: ib?.item.hsnCode ?? null }, brand: { name: ib?.brand.name ?? "" } } };
    });
  const transit = lines.some((l) => enc.qty(l.inTransit) > 0);
  const manage = can(actor, "stock.transfer");
  const podMissing = c.type === "CLIENT_DELIVERY" && c.status === "DISPATCHED" && !(await deliveryProof(null, orgId, id, !!c.direct)).length;
  /** Direct supply: the supplier's delivery challan / invoice must be on the challan before it can be dispatched. */
  const supplierProofMissing = !!c.direct && c.status === "DRAFT" && !(await supplierProof(null, orgId, id)).length;
  const loc = (lid: string | null) => {
    const l = lid ? locs.get(lid) : undefined;
    return l ? { id: l.id, name: l.name, address: l.address } : null;
  };
  const p = projects(c.projectId ?? null);
  const party = c.partyId ? parties.get(c.partyId) : undefined;
  return {
    challan: {
      ...c,
      dispatchDate: dateOf(c.dispatchDate),
      expectedDate: dateOf(c.expectedDate),
      deliveredDate: dateOf(c.deliveredDate),
      dispatchedAt: dateOf(c.dispatchedAt),
      createdAt: dateReq(c.createdAt),
      updatedAt: dateReq(c.updatedAt),
      project: p ? { id: p.id, code: p.code, name: p.name } : null,
      fromLocation: loc(c.fromLocationId),
      toLocation: loc(c.toLocationId),
      party: party ? { id: party.id, name: party.name, address: party.address, gstin: party.gstin } : null,
      /** Client deliveries made against an order with addresses: consignee and bill-to as frozen on the challan. */
      shipTo: snapshotFrom(c.shipTo),
      billTo: snapshotFrom(c.billTo),
      /** Direct from supplier: the supplier (PO party) and the receipt posted on dispatch. */
      direct: c.direct === true,
      supplier: c.direct && c.supplierId ? (() => { const sp = parties.get(c.supplierId); return { id: c.supplierId as string, name: sp?.name ?? c.supplierName ?? "Supplier", address: sp?.address ?? null, city: sp?.city ?? null, gstin: sp?.gstin ?? null, stateCode: sp?.stateCode ?? null }; })() : null,
      directGrn: directGrnSnap?.exists ? { id: directGrnSnap.id, number: directGrnSnap.get("number") as string } : null,
      po: poSnap?.exists ? { id: poSnap.id, number: poSnap.get("number") } : null,
      so: soSnap?.exists ? { id: soSnap.id, number: soSnap.get("number") } : null,
      createdBy: { fullName: users(c.createdById)?.fullName ?? "—" },
      dispatchedBy: users(c.dispatchedById) ? { fullName: users(c.dispatchedById)!.fullName } : null,
      grns: grns.docs.map((g) => ({ id: g.id, number: g.get("number"), status: g.get("status"), receiptDate: dateReq(g.get("receiptDate")) })),
      lines,
    },
    internal,
    podMissing,
    supplierProofMissing,
    can: {
      dispatch: manage && c.status === "DRAFT" && !supplierProofMissing,
      cancel: manage && c.status === "DRAFT",
      deliver: manage && !internal && c.status === "DISPATCHED" && !podMissing,
      receive: can(actor, "grn.create") && internal && ["DISPATCHED", "PARTIALLY_RECEIVED"].includes(c.status),
      closeDiscrepancy: manage && internal && ["DISPATCHED", "PARTIALLY_RECEIVED"].includes(c.status) && transit,
      writeOff: can(actor, "stock.adjust"),
    },
  } as unknown as Awaited<ReturnType<Api["getChallan"]>>;
};

export const listChallans: Api["listChallans"] = async (actor, raw) => {
  requirePermission(actor, "grn.view");
  const q = challanListQuerySchema.parse(raw ?? {});
  const orgId = actor.organizationId;
  const [snap, visible, projects, locs] = await Promise.all([col(orgId, COL.challans).get(), scopeFilter(actor), projectRefs(orgId), locationsById(orgId)]);
  const all = snap.docs.map((d) => ({ ...d.data(), id: d.id }) as Doc).filter((c) => visible(c.projectId));
  const has = (s: unknown) => !!q.q && String(s ?? "").toLowerCase().includes(q.q.toLowerCase());
  const rows = all
    .filter((c) => (!q.status || c.status === q.status) && (!q.type || c.type === q.type) && (!q.projectId || c.projectId === q.projectId || c.toProjectId === q.projectId || locs.get(c.fromLocationId)?.projectId === q.projectId) && (!q.q || has(c.number) || has(c.vehicleNo) || has(c.partyName)))
    .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0));
  const byStatus: Record<string, number> = {};
  for (const c of all) byStatus[c.status] = (byStatus[c.status] ?? 0) + 1;
  return {
    total: rows.length,
    page: q.page,
    pageSize: q.pageSize,
    query: q,
    rows: rows.slice((q.page - 1) * q.pageSize, q.page * q.pageSize).map((c) => {
      const p = projects(c.projectId ?? null);
      return { ...c, dispatchDate: dateOf(c.dispatchDate), expectedDate: dateOf(c.expectedDate), createdAt: dateReq(c.createdAt), project: p ? { id: p.id, code: p.code } : null, fromLocation: locs.get(c.fromLocationId) ? { name: locs.get(c.fromLocationId)!.name } : null, toLocation: c.toLocationId && locs.get(c.toLocationId) ? { name: locs.get(c.toLocationId)!.name } : null, party: c.partyName ? { name: c.partyName } : null, _count: { lines: ((c.lines ?? []) as unknown[]).length } };
    }),
    byStatus,
  } as unknown as Awaited<ReturnType<Api["listChallans"]>>;
};

export const challanAccess: Api["challanAccess"] = async (actor, id) => {
  if (!can(actor, "grn.view")) return null;
  const s = await ref(actor.organizationId, COL.challans, id).get();
  if (!s.exists || !(await scopeFilter(actor))(s.get("projectId"))) return null;
  const status = s.get("status");
  return { projectId: s.get("projectId") ?? null, label: s.get("number"), canView: true, canUpload: can(actor, "stock.transfer") || can(actor, "grn.create"), locked: status !== "DRAFT" && status !== "DISPATCHED" };
};

export const challanFormData: Api["challanFormData"] = async (actor) => {
  requirePermission(actor, "stock.transfer");
  const orgId = actor.organizationId;
  const [balances, pos, sos, visible, required] = await Promise.all([
    col(orgId, COL.stockBalances).where("onHand", ">", 0).get(),
    col(orgId, COL.purchaseOrders).where("status", "in", ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED"]).get(),
    col(orgId, COL.salesOrders).where("status", "in", ["APPROVED", "PARTIALLY_FULFILLED"]).get(),
    scopeFilter(actor),
    requiredScopeFilter(actor),
  ]);
  return {
    stock: balances.docs.map((b) => ({ itemBrandId: b.get("itemBrandId") as string, locationId: b.get("locationId") as string, onHand: dec.qty(b.get("onHand")) })),
    pos: pos.docs.filter((p) => visible(p.get("projectId"))).sort((a, b) => String(b.get("orderDate")).localeCompare(String(a.get("orderDate")))).slice(0, 300).map((p) => ({ id: p.id, number: p.get("number") as string, partyId: p.get("partyId") as string, projectId: (p.get("projectId") ?? null) as string | null, lines: ((p.get("lines") ?? []) as DocumentData[]).filter((l) => l.itemBrandId).map((l) => ({ itemBrandId: l.itemBrandId as string, pending: dec.qty(pendingOnPo(l)) })) })),
    sos: sos.docs
      .filter((s) => required(s.get("projectId")))
      .sort((a, b) => String(b.get("orderDate")).localeCompare(String(a.get("orderDate"))))
      .slice(0, 300)
      .map((s) => ({ id: s.id, number: s.get("number") as string, partyId: s.get("partyId") as string, projectId: s.get("projectId") as string, lines: ((s.get("lines") ?? []) as DocumentData[]).filter((l) => l.itemBrandId).map((l) => ({ itemBrandId: l.itemBrandId as string, brands: lineBrandIds(l), pending: dec.qty((l.quantity ?? 0) - ((l.deliveredQty ?? 0) - (l.returnedQty ?? 0))) })) }))
      .filter((s) => s.lines.some((l) => Number(l.pending) > 0)),
  } as unknown as Awaited<ReturnType<Api["challanFormData"]>>;
};

export { challanStatusOf };
