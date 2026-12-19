import "server-only";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { FieldValue, type DocumentData, type Transaction } from "firebase-admin/firestore";
import { z } from "zod";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { COL, TOP, orgPath } from "@/lib/firebase/paths";
import { allocateDocNumber, auditTx, col, newId, nowTs, paginate, ref, str, toDate, toDateReq } from "@/lib/firebase/store";
import { formatDate } from "@/lib/format";
import { sendMailReported } from "@/lib/mail";
import { formatINR, taxModeFor } from "@/lib/money";
import { can, type Actor } from "@/lib/permissions/definitions";
import { optionalText, text } from "@/lib/validations/common";
import { parseInput, requireAnyPermission, requirePermission } from "@/modules/commercial/core";
import { assertProjectUsableFs, assertTransition, dec, enc, getCommercialSettingsFs, itemBrandsById, notifyTx, partiesById, projectRefs, requiredScopeFilter } from "@/modules/commercial/core.fs";
import { computeMilestones, validateSchedule, type MilestoneInput } from "@/modules/commercial/payment-terms";
import { priceDocument } from "@/modules/commercial/pricing";
import { todayString } from "@/modules/inventory/serialize";
import { decM, decP, decQ, decR, loadClientFs, milestoneDocs, milestoneRow, partySelect, userRefs, type D } from "./fs-shared";
import type { Api } from "./quotation.types";
import { formValues, quotationLink, quotationSchema } from "./quotation.shared";
import type { QuotationSnapshot } from "./quotation.types";
import { prepareSalesOrderCreate } from "./sales-order.fs";

/**
 * Client quotations on Firestore — `clientQuotations/{id}` (ClientQuotation + embedded `lines[]`
 * + `milestones[]`, milestone percent at rate scale ×10⁴) and `quotationRevisions/{id}`.
 * Public link: `accessToken` (64 hex, random) looked up within the installation's organisation
 * (`system/bootstrap.orgId`). Conversion to a Sales Order is idempotent: the quotation is read
 * (locked) in the converting transaction and `convertedSoId` is set with the new order.
 */

type QuotationData = z.output<typeof quotationSchema>;
const EDITABLE = ["DRAFT"] as const;
const qRef = (orgId: string, id: string) => ref(orgId, COL.clientQuotations, id);

/** Stored quotation → Prisma ClientQuotation row (+ lines, milestones) for formValues / pages. */
function quoteRow(d: D) {
  return {
    id: d.id,
    organizationId: d.organizationId,
    number: d.number,
    projectId: d.projectId,
    partyId: d.partyId,
    subject: str(d.subject),
    quoteDate: toDateReq(d.quoteDate),
    validUntil: toDate(d.validUntil),
    revision: d.revision ?? 0,
    status: d.status,
    statusNote: str(d.statusNote),
    taxMode: d.taxMode,
    placeOfSupply: str(d.placeOfSupply),
    taxable: decM(d.taxable),
    taxAmount: decM(d.taxAmount),
    roundOff: decM(d.roundOff),
    total: decM(d.total),
    deliveryTerms: str(d.deliveryTerms),
    paymentTermsText: str(d.paymentTermsText),
    terms: str(d.terms),
    notes: str(d.notes),
    accessToken: d.accessToken,
    sentAt: toDate(d.sentAt),
    sentVia: str(d.sentVia),
    viewedAt: toDate(d.viewedAt),
    otpHash: str(d.otpHash),
    otpExpiresAt: toDate(d.otpExpiresAt),
    otpAttempts: d.otpAttempts ?? 0,
    acceptedAt: toDate(d.acceptedAt),
    acceptanceMethod: str(d.acceptanceMethod),
    acceptedByName: str(d.acceptedByName),
    acceptedByEmail: str(d.acceptedByEmail),
    acceptedByRole: str(d.acceptedByRole),
    acceptedIp: str(d.acceptedIp),
    acceptedAgent: str(d.acceptedAgent),
    acceptanceNote: str(d.acceptanceNote),
    acceptedRevision: typeof d.acceptedRevision === "number" ? d.acceptedRevision : null,
    acceptedSnapshot: d.acceptedSnapshot ?? null,
    rejectedAt: toDate(d.rejectedAt),
    rejectionReason: str(d.rejectionReason),
    convertedSoId: str(d.convertedSoId),
    convertedAt: toDate(d.convertedAt),
    version: d.version ?? 1,
    createdById: d.createdById,
    submittedById: str(d.submittedById),
    submittedAt: toDate(d.submittedAt),
    approvedById: str(d.approvedById),
    approvedAt: toDate(d.approvedAt),
    createdAt: toDateReq(d.createdAt),
    updatedAt: toDateReq(d.updatedAt),
    lines: [...((d.lines ?? []) as DocumentData[])]
      .sort((a, b) => a.lineNo - b.lineNo)
      .map((l) => ({ id: l.id, quotationId: d.id, lineNo: l.lineNo, itemBrandId: str(l.itemBrandId), allowedItemBrandIds: allowedList(l), description: l.description, brand: str(l.brand), hsnSac: str(l.hsnSac), unit: l.unit, quantity: decQ(l.quantity), rate: decR(l.rate), discountPct: decP(l.discountPct), gstRate: decP(l.gstRate), taxable: decM(l.taxable), taxAmount: decM(l.taxAmount), total: decM(l.total) })),
    milestones: [...((d.milestones ?? []) as DocumentData[])].sort((a, b) => a.sortOrder - b.sortOrder).map((m) => milestoneRow(m, { quotationId: d.id, organizationId: d.organizationId })),
  };
}

/** Allowed brands of a stored line (older lines: just their one brand, if any). */
const allowedList = (l: DocumentData): string[] => (Array.isArray(l.allowedItemBrandIds) && l.allowedItemBrandIds.length ? (l.allowedItemBrandIds as string[]) : l.itemBrandId ? [l.itemBrandId as string] : []);

async function loadScoped(actor: Actor, id: string): Promise<D> {
  const s = await qRef(actor.organizationId, id).get();
  if (!s.exists || !(await requiredScopeFilter(actor))(s.get("projectId"))) throw new NotFoundError("Quotation");
  return { ...s.data()!, id: s.id };
}

/** Validates, prices and builds the schedule (pure + cached masters). */
async function build(actor: Actor, data: QuotationData) {
  const party = await loadClientFs(actor, data.partyId);
  const settings = await getCommercialSettingsFs(actor.organizationId);
  if (!party.stateCode) throw new ValidationError(`Set the state on ${party.name} first — it decides CGST + SGST or IGST.`, { partyId: "Client has no state." });
  const mode = taxModeFor(settings.stateCode, party.stateCode);
  const ibs = await itemBrandsById(actor.organizationId);
  // Catalogue lines: every ticked brand must be a brand of the same item; the brand text is their names ("A / B").
  const lines = data.lines.map((l, i) => {
    const allowed = [...new Set(l.allowedItemBrandIds?.length ? l.allowedItemBrandIds : l.itemBrandId ? [l.itemBrandId] : [])];
    for (const id of allowed) {
      if (!ibs.has(id)) throw new ValidationError("An item no longer exists.", { [`lines.${i}.itemBrandId`]: "Not found." });
      if (ibs.get(id)!.itemId !== ibs.get(allowed[0]!)!.itemId) throw new ValidationError("All brands ticked on a line must belong to the same item.", { [`lines.${i}.itemBrandId`]: "Brands of different items." });
    }
    return { ...l, itemBrandId: allowed[0] ?? null, allowedItemBrandIds: allowed, brand: allowed.length ? allowed.map((id) => ibs.get(id)!.brand.name).join(" / ") : l.brand };
  });
  const priced = priceDocument(lines, mode, { roundToRupee: true });
  const t = priced.totals;
  const errors = validateSchedule(t.total, data.milestones as MilestoneInput[]);
  if (errors.length) throw new ValidationError(errors[0]!, { milestones: errors.join(" ") });
  const schedule = computeMilestones(t.total, data.milestones as MilestoneInput[]);
  if (data.validUntil && data.validUntil < data.quoteDate) throw new ValidationError("Valid-until must be on or after the quotation date.", { validUntil: "Before the quotation date." });
  return {
    party,
    total: t.total,
    header: { projectId: data.projectId, partyId: data.partyId, partyName: party.name, subject: data.subject, quoteDate: data.quoteDate, validUntil: data.validUntil, deliveryTerms: data.deliveryTerms, paymentTermsText: data.paymentTermsText, terms: data.terms, notes: data.notes, taxMode: mode, placeOfSupply: party.stateCode, taxable: enc.money(t.taxable), taxAmount: enc.money(t.tax), roundOff: enc.money(t.roundOff), total: enc.money(t.total) },
    lines: priced.lines.map((l, i) => ({ id: newId(), lineNo: i + 1, itemBrandId: l.itemBrandId, allowedItemBrandIds: l.allowedItemBrandIds, description: l.description, brand: l.brand, hsnSac: l.hsnSac, unit: l.unit, quantity: enc.qty(l.quantity), rate: enc.rate(l.rate), discountPct: enc.pct(l.discountPct), gstRate: enc.pct(l.gstRate), taxable: enc.money(l.amounts.taxable), taxAmount: enc.money(l.amounts.tax), total: enc.money(l.amounts.total) })),
    milestones: milestoneDocs(schedule.rows, newId),
  };
}

export const createQuotation: Api["createQuotation"] = async (actor, input) => {
  requirePermission(actor, "so.manage");
  const data = parseInput(quotationSchema, input);
  const project = await assertProjectUsableFs(actor, data.projectId);
  const orgId = actor.organizationId;
  const { header, lines, milestones, party, total } = await build(actor, data);
  const id = newId();
  const doc = await adminDb().runTransaction(async (tx) => {
    const number = await allocateDocNumber(tx, orgId, "QT", new Date(`${header.quoteDate}T00:00:00.000Z`));
    const now = nowTs();
    const d = { organizationId: orgId, number, ...header, projectCode: project.code, revision: 0, status: "DRAFT", statusNote: null, accessToken: randomBytes(32).toString("hex"), sentAt: null, sentVia: null, viewedAt: null, otpHash: null, otpExpiresAt: null, otpAttempts: 0, acceptedAt: null, acceptanceMethod: null, acceptedByName: null, acceptedByEmail: null, acceptedByRole: null, acceptedIp: null, acceptedAgent: null, acceptanceNote: null, acceptedRevision: null, acceptedSnapshot: null, rejectedAt: null, rejectionReason: null, convertedSoId: null, convertedAt: null, version: 1, createdById: actor.id, submittedById: null, submittedAt: null, approvedById: null, approvedAt: null, createdAt: now, updatedAt: now, lines, milestones };
    tx.create(qRef(orgId, id), d);
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "quotation.created", entityType: "client_quotation", entityId: id, projectId: data.projectId, summary: `Created quotation ${number} for ${party.name} (${project.code}) – ${formatINR(total)}` });
    return d;
  });
  return quoteRow({ ...doc, id }) as unknown as Awaited<ReturnType<Api["createQuotation"]>>;
};

export const updateQuotation: Api["updateQuotation"] = async (actor, id, version, input) => {
  requirePermission(actor, "so.manage");
  const data = parseInput(quotationSchema, input);
  const before = await loadScoped(actor, id);
  if (!(EDITABLE as readonly string[]).includes(before.status)) throw new ValidationError("Only draft quotations can be edited. Use “Revise” to change a sent quotation.");
  if (data.projectId !== before.projectId) throw new ValidationError("A quotation cannot move to another project.", { projectId: "Cannot change." });
  const { header, lines, milestones, total } = await build(actor, data);
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(qRef(actor.organizationId, id));
    assertTransition(snap.data(), EDITABLE, version, "quotation");
    tx.update(snap.ref, { ...header, statusNote: null, lines, milestones, version: FieldValue.increment(1), updatedAt: nowTs() });
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "quotation.updated", entityType: "client_quotation", entityId: id, projectId: before.projectId, summary: `Edited quotation ${before.number} – ${formatINR(total)}` });
  });
};

export const loadQuotationScoped: Api["loadQuotationScoped"] = async (actor, id) => quoteRow(await loadScoped(actor, id)) as unknown as Awaited<ReturnType<Api["loadQuotationScoped"]>>;

export const duplicateQuotation: Api["duplicateQuotation"] = async (actor, id) => {
  requirePermission(actor, "so.manage");
  const q = await loadQuotationScoped(actor, id);
  return createQuotation(actor, { ...formValues(q), quoteDate: todayString(), validUntil: null });
};

/** quotation.snapshotOf on a stored quotation (decimal strings). */
function snapshotOf(q: DocumentData): QuotationSnapshot {
  return {
    number: q.number,
    revision: q.revision ?? 0,
    quoteDate: q.quoteDate,
    validUntil: q.validUntil ?? null,
    taxMode: q.taxMode,
    taxable: dec.money(q.taxable),
    taxAmount: dec.money(q.taxAmount),
    roundOff: dec.money(q.roundOff),
    total: dec.money(q.total),
    deliveryTerms: q.deliveryTerms ?? null,
    paymentTermsText: q.paymentTermsText ?? null,
    terms: q.terms ?? null,
    lines: [...((q.lines ?? []) as DocumentData[])].sort((a, b) => a.lineNo - b.lineNo).map((l) => ({ lineNo: l.lineNo, itemBrandId: l.itemBrandId ?? null, allowedItemBrandIds: allowedList(l), description: l.description, brand: l.brand ?? null, hsnSac: l.hsnSac ?? null, unit: l.unit, quantity: dec.qty(l.quantity), rate: dec.rate(l.rate), discountPct: Number(dec.pct(l.discountPct)).toFixed(2), gstRate: Number(dec.pct(l.gstRate)).toFixed(2), taxable: dec.money(l.taxable), taxAmount: dec.money(l.taxAmount), total: dec.money(l.total) })),
    milestones: [...((q.milestones ?? []) as DocumentData[])].sort((a, b) => a.sortOrder - b.sortOrder).map((m) => ({ label: m.label, basis: m.basis, percent: m.percent === null || m.percent === undefined ? null : dec.rate(m.percent), amount: dec.money(m.amount), trigger: m.trigger, dueDate: m.dueDate ?? null, days: m.days ?? null, note: m.note ?? null, scope: m.scope === "TOTAL" ? "TOTAL" : "PER_ITEM" })),
  } as unknown as QuotationSnapshot;
}

export const quotationAction: Api["quotationAction"] = async (actor, id, action, opts) => {
  const q = await loadScoped(actor, id);
  const orgId = actor.organizationId;
  const log = (tx: Transaction, verb: string, extra = "") => auditTx(tx, { organizationId: orgId, actorId: actor.id, action: `quotation.${action}`, entityType: "client_quotation", entityId: id, projectId: q.projectId, summary: `${verb} quotation ${q.number}${q.revision ? ` (rev ${q.revision})` : ""}${extra}${opts.note ? ` – ${opts.note}` : ""}` });
  const need = (v: string | null | undefined, msg: string) => {
    if (!v?.trim()) throw new ValidationError(msg, { note: "Required." });
  };
  const run = (from: readonly string[], fn: (tx: Transaction, cur: DocumentData) => void) =>
    adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(qRef(orgId, id));
      assertTransition(snap.data(), from, opts.version, "quotation");
      fn(tx, snap.data()!);
    });
  const upd = (tx: Transaction, data: Record<string, unknown>) => tx.update(qRef(orgId, id), { ...data, version: FieldValue.increment(1), updatedAt: nowTs() });
  switch (action) {
    case "submit":
      requireAnyPermission(actor, ["so.manage", "so.approve"]);
      return run(EDITABLE, (tx) => {
        const now = nowTs();
        upd(tx, { status: "APPROVED", submittedById: actor.id, submittedAt: now, approvedById: actor.id, approvedAt: now, statusNote: null });
        log(tx, "Finalized", ` (${formatINR(dec.money(q.total))})`);
      });
    case "approve":
    case "reject_approval":
      requireAnyPermission(actor, ["so.manage", "so.approve"]);
      if (action === "reject_approval") need(opts.note, "Give a reason so the quotation can be corrected.");
      return run(["PENDING_APPROVAL"], (tx) => {
        upd(tx, action === "approve" ? { status: "APPROVED", approvedById: actor.id, approvedAt: nowTs(), statusNote: null } : { status: "DRAFT", statusNote: opts.note ?? null });
        log(tx, action === "approve" ? "Approved" : "Returned for correction");
      });
    case "mark_sent":
      requirePermission(actor, "so.manage");
      return run(["APPROVED", "SENT"], (tx, cur) => {
        upd(tx, { status: "SENT", sentAt: cur.sentAt ?? nowTs(), sentVia: opts.via ?? cur.sentVia ?? "manual" });
        log(tx, "Marked as sent to the client", opts.via ? ` via ${opts.via}` : "");
      });
    case "revise":
      requirePermission(actor, "so.manage");
      need(opts.note, "Give a reason for the revision.");
      return run(["APPROVED", "SENT", "REJECTED"], (tx, cur) => {
        tx.create(ref(orgId, COL.quotationRevisions, newId()), { organizationId: orgId, quotationId: id, revision: cur.revision ?? 0, snapshot: JSON.parse(JSON.stringify(snapshotOf(cur))), reason: opts.note ?? null, createdById: actor.id, createdAt: nowTs() });
        upd(tx, { status: "DRAFT", revision: (cur.revision ?? 0) + 1, statusNote: null, approvedById: null, approvedAt: null, submittedById: null, submittedAt: null, viewedAt: null, rejectedAt: null, rejectionReason: null, otpHash: null, otpExpiresAt: null, otpAttempts: 0 });
        log(tx, "Opened revision", ` ${(cur.revision ?? 0) + 1}`);
      });
    case "client_rejected":
      requirePermission(actor, "so.manage");
      need(opts.note, "Record the client's reason.");
      return run(["APPROVED", "SENT"], (tx) => {
        upd(tx, { status: "REJECTED", rejectedAt: nowTs(), rejectionReason: opts.note ?? null });
        log(tx, "Recorded client rejection of");
      });
    case "cancel":
      requirePermission(actor, "so.manage");
      need(opts.note, "Give a reason for cancelling.");
      return run(["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENT", "REJECTED"], (tx) => {
        upd(tx, { status: "CANCELLED", statusNote: opts.note ?? null });
        log(tx, "Cancelled");
      });
  }
};

const acceptSchema = z.object({ acceptedByName: text("Accepted by", 120, 2), acceptedByRole: optionalText("Designation", 120), acceptedByEmail: z.string().trim().email("Enter a valid email.").max(160).optional().nullable().or(z.literal("")).transform((v) => (v ? v : null)), note: text("How was it accepted (e.g. signed copy, email of 12 Nov)", 1000, 5) });

export const recordAcceptance: Api["recordAcceptance"] = async (actor, id, version, input) => {
  requireAnyPermission(actor, ["so.manage", "so.approve"], "You do not have permission to record a client acceptance.");
  const data = parseInput(acceptSchema, input);
  const q = await loadScoped(actor, id);
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(qRef(actor.organizationId, id));
    assertTransition(snap.data(), ["APPROVED", "SENT"], version, "quotation");
    const cur = snap.data()!;
    tx.update(snap.ref, { status: "ACCEPTED", acceptedAt: nowTs(), acceptanceMethod: "RECORDED_BY_STAFF", acceptedByName: data.acceptedByName, acceptedByRole: data.acceptedByRole, acceptedByEmail: data.acceptedByEmail, acceptanceNote: data.note, acceptedRevision: cur.revision ?? 0, acceptedSnapshot: JSON.parse(JSON.stringify(snapshotOf(cur))), otpHash: null, version: FieldValue.increment(1), updatedAt: nowTs() });
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "quotation.accepted", entityType: "client_quotation", entityId: id, projectId: q.projectId, summary: `Recorded client acceptance of ${q.number} (rev ${q.revision ?? 0}) by ${data.acceptedByName} – ${data.note}` });
  });
};

/** Accepted quotation → draft Sales Order with the ACCEPTED values and schedule; idempotent. */
export const convertToSalesOrder: Api["convertToSalesOrder"] = async (actor, id) => {
  requirePermission(actor, "so.manage");
  const q0 = await loadScoped(actor, id);
  const project = await assertProjectUsableFs(actor, q0.projectId);
  const orgId = actor.organizationId;
  return adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(qRef(orgId, id));
    const q = snap.data()!;
    if (q.convertedSoId) return { soId: q.convertedSoId as string, created: false };
    if (q.status !== "ACCEPTED") throw new ValidationError("Only an accepted quotation can be converted to a sales order.");
    const snapV = (q.acceptedSnapshot ?? snapshotOf(q)) as QuotationSnapshot;
    const ms: MilestoneInput[] = snapV.milestones.map((m) => ({ label: m.label, basis: m.basis === "AMOUNT" ? "AMOUNT" : "PERCENT", value: m.basis === "AMOUNT" ? m.amount : (m.percent ?? "0"), trigger: m.trigger as MilestoneInput["trigger"], dueDate: m.dueDate, days: m.days, note: m.note, scope: ((m as { scope?: string }).scope === "TOTAL" ? "TOTAL" : "PER_ITEM") as MilestoneInput["scope"] }));
    const so = await prepareSalesOrderCreate(
      tx,
      actor,
      {
        projectId: q.projectId,
        partyId: q.partyId,
        orderDate: todayString(),
        deliveryAddress: project.siteAddress ?? null,
        paymentTerms: snapV.milestones.map((m) => `${m.basis === "PERCENT" ? `${m.percent}%` : `₹${m.amount}`} ${m.label}`).join("; ").slice(0, 500) || null,
        billingSchedule: snapV.paymentTermsText,
        deliverySchedule: snapV.deliveryTerms,
        notes: `From quotation ${q.number}${snapV.revision ? ` rev ${snapV.revision}` : ""}, accepted ${q.acceptedAt ? formatDate(toDateReq(q.acceptedAt)) : ""}.`,
        lines: snapV.lines.map((l) => ({ itemBrandId: l.itemBrandId, allowedItemBrandIds: l.allowedItemBrandIds?.length ? l.allowedItemBrandIds : undefined, description: l.description, hsnSac: l.hsnSac, unit: l.unit, quantity: l.quantity, rate: l.rate, discountPct: l.discountPct, gstRate: l.gstRate })),
      },
      project.code,
      ` (from quotation ${q.number})`,
      { milestones: ms, validateSchedule: false },
    );
    so.write();
    tx.update(snap.ref, { status: "CONVERTED", convertedSoId: so.id, convertedAt: nowTs(), version: FieldValue.increment(1), updatedAt: nowTs() });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "quotation.converted", entityType: "client_quotation", entityId: id, projectId: q.projectId, summary: `Converted quotation ${q.number} into sales order ${so.number}` });
    return { soId: so.id, created: true };
  });
};

export const emailQuotation: Api["emailQuotation"] = async (actor, id, input) => {
  requirePermission(actor, "so.manage");
  const data = parseInput(z.object({ to: z.string().trim().email("Enter a valid email."), message: optionalText("Message", 2000) }), input);
  const q = await loadScoped(actor, id);
  if (!["APPROVED", "SENT"].includes(q.status)) throw new ValidationError("Only an approved quotation can be sent to the client.");
  const org = (await adminDb().doc(orgPath(actor.organizationId)).get()).data() ?? {};
  const company = org.legalName || org.name;
  const partyName = (await partiesById(actor.organizationId)).get(q.partyId)?.name ?? "Sir / Madam";
  const validUntil = toDate(q.validUntil);
  const res = await sendMailReported({
    to: data.to,
    subject: `Quotation ${q.number} from ${company}`,
    text: `${data.message ? `${data.message}\n\n` : `Dear ${partyName},\n\nPlease find our quotation ${q.number}${q.subject ? ` – ${q.subject}` : ""} for ${formatINR(dec.money(q.total))}.\n\n`}View, download and accept it here (secure link${validUntil ? `, valid until ${formatDate(validUntil)}` : ""}):\n${quotationLink(q.accessToken)}\n\nRegards,\n${company}`,
  });
  if (!res.delivered) return res;
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(qRef(actor.organizationId, id));
    tx.update(snap.ref, { status: "SENT", sentAt: snap.get("sentAt") ?? nowTs(), sentVia: "email", version: FieldValue.increment(1), updatedAt: nowTs() });
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "quotation.emailed", entityType: "client_quotation", entityId: id, projectId: q.projectId, summary: `Emailed quotation ${q.number} to ${data.to} (accepted by the mail server)` });
  });
  return res;
};

// ─────────────────────────── Client link (public) ───────────────────────────

const tokenOk = (t: string) => /^[a-f0-9]{64}$/.test(t);
const hashCode = (code: string, salt: string) => createHash("sha256").update(`${salt}:${code}`).digest("hex");
const maskEmail = (e: string) => e.replace(/^(.)(.*)(@.*)$/, (_m, a: string, b: string, c: string) => `${a}${"•".repeat(Math.min(b.length, 6))}${c}`);
const isExpired = (validUntil: unknown) => typeof validUntil === "string" && validUntil < todayString();

/** The installation's organisation (single-org deployment, `system/bootstrap`). */
async function installationOrg(): Promise<string | null> {
  return ((await adminDb().collection(TOP.system).doc("bootstrap").get()).get("orgId") as string | undefined) ?? null;
}

async function findByToken(token: string): Promise<D | null> {
  if (!tokenOk(token)) return null;
  const orgId = await installationOrg();
  if (!orgId) return null;
  const snap = await col(orgId, COL.clientQuotations).where("accessToken", "==", token).limit(1).get();
  const d = snap.docs[0];
  return d ? { ...d.data(), id: d.id } : null;
}

/** Minimal record for the public PDF route. */
export const quotationByToken: Api["quotationByToken"] = async (token) => {
  const q = await findByToken(token);
  return q ? { id: q.id, organizationId: q.organizationId, status: q.status, createdById: q.createdById } : null;
};

async function publicView(q: D) {
  const orgId = q.organizationId as string;
  const [org, parties, projectOf, names] = await Promise.all([adminDb().doc(orgPath(orgId)).get(), partiesById(orgId), projectRefs(orgId), itemBrandsById(orgId)]);
  const o = org.data() ?? {};
  const row = quoteRow(q);
  return {
    ...row,
    organization: { name: o.name ?? "", legalName: o.legalName ?? null, address: o.address ?? null, phone: o.phone ?? null, email: o.email ?? null },
    party: partySelect(parties.get(q.partyId)),
    project: projectOf(q.projectId) ?? { id: q.projectId, code: "", name: "", siteAddress: null },
    lines: row.lines.map((l) => {
      const ib = l.itemBrandId ? names.get(l.itemBrandId) : undefined;
      return { ...l, itemBrand: ib ? { id: ib.id, item: { code: ib.item.code, name: ib.item.name }, brand: { name: ib.brand.name } } : null };
    }),
  };
}

export const getPublicQuotation: Api["getPublicQuotation"] = async (token) => {
  const q = await findByToken(token);
  if (!q || ["DRAFT", "PENDING_APPROVAL", "CANCELLED"].includes(q.status)) return null;
  if (!q.viewedAt && q.status === "SENT") await qRef(q.organizationId, q.id).update({ viewedAt: nowTs() });
  const view = await publicView(q);
  return { q: view, expired: isExpired(q.validUntil), canRespond: ["APPROVED", "SENT"].includes(q.status) && !isExpired(q.validUntil), emailOnFile: view.party.email ? maskEmail(view.party.email) : null } as unknown as Awaited<ReturnType<Api["getPublicQuotation"]>>;
};

export const requestAcceptanceCode: Api["requestAcceptanceCode"] = async (token) => {
  const q = await findByToken(token);
  if (!q || !["APPROVED", "SENT"].includes(q.status) || isExpired(q.validUntil)) throw new ValidationError("This quotation can no longer be accepted online.");
  const parties = await partiesById(q.organizationId);
  const email = parties.get(q.partyId)?.email;
  if (!email) throw new ValidationError("We have no email address on file for your company. Please confirm acceptance with our team directly.");
  const exp = toDate(q.otpExpiresAt);
  if (exp && exp.getTime() - 14 * 60_000 > Date.now()) throw new ValidationError("A code was sent less than a minute ago. Please check your inbox.");
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  await qRef(q.organizationId, q.id).update({ otpHash: hashCode(code, q.id), otpExpiresAt: new Date(Date.now() + 15 * 60_000), otpAttempts: 0 });
  const o = (await adminDb().doc(orgPath(q.organizationId)).get()).data() ?? {};
  const company = o.legalName || o.name;
  const res = await sendMailReported({ to: email, subject: `Your code to accept quotation ${q.number}`, text: `Your one-time code to accept quotation ${q.number} from ${company} is: ${code}\n\nIt is valid for 15 minutes. If you did not request it, ignore this email.` });
  if (!res.delivered) throw new ValidationError("We could not send the verification email right now. Please confirm acceptance with our team directly.");
  return { sentTo: maskEmail(email) };
};

const publicAcceptSchema = z.object({ code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code."), name: text("Your name", 120, 2), role: optionalText("Designation", 120), note: optionalText("Remarks", 1000) });

export const acceptViaLink: Api["acceptViaLink"] = async (token, input, meta) => {
  const data = parseInput(publicAcceptSchema, input);
  const q0 = await findByToken(token);
  if (!q0) throw new NotFoundError("Quotation");
  const orgId = q0.organizationId as string;
  const email = (await partiesById(orgId)).get(q0.partyId)?.email ?? null;
  const partyName = (await partiesById(orgId)).get(q0.partyId)?.name ?? "Client";
  // Wrong codes are counted outside the failing transaction (a thrown error would roll the count back).
  const outcome = await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(qRef(orgId, q0.id));
    const q = snap.data()!;
    if (!["APPROVED", "SENT"].includes(q.status) || isExpired(q.validUntil)) throw new ValidationError("This quotation can no longer be accepted online.");
    const exp = toDate(q.otpExpiresAt);
    if (!q.otpHash || !exp || exp < new Date()) throw new ValidationError("The code has expired. Request a new one.");
    if ((q.otpAttempts ?? 0) >= 5) throw new ValidationError("Too many wrong attempts. Request a new code.");
    const ok = timingSafeEqual(Buffer.from(hashCode(data.code, q0.id)), Buffer.from(q.otpHash));
    if (!ok) {
      tx.update(snap.ref, { otpAttempts: FieldValue.increment(1) });
      return "wrong" as const;
    }
    tx.update(snap.ref, { status: "ACCEPTED", acceptedAt: nowTs(), acceptanceMethod: "CLIENT_LINK_OTP", acceptedByName: data.name, acceptedByRole: data.role, acceptedByEmail: email, acceptanceNote: data.note, acceptedIp: meta.ip?.slice(0, 64) ?? null, acceptedAgent: meta.userAgent?.slice(0, 300) ?? null, acceptedRevision: q.revision ?? 0, acceptedSnapshot: JSON.parse(JSON.stringify(snapshotOf(q))), otpHash: null, otpExpiresAt: null, version: FieldValue.increment(1), updatedAt: nowTs() });
    auditTx(tx, { organizationId: orgId, actorId: null, action: "quotation.accepted", entityType: "client_quotation", entityId: q0.id, projectId: q.projectId, summary: `Client accepted ${q.number} (rev ${q.revision ?? 0}) online — ${data.name}${data.role ? `, ${data.role}` : ""}; verified by code sent to ${email}; IP ${meta.ip ?? "unknown"}` });
    notifyTx(tx, orgId, [q.createdById], { type: "quotation", title: `${partyName} accepted quotation ${q.number}`, link: `/quotations/${q0.id}` });
    return "ok" as const;
  });
  if (outcome === "wrong") throw new ConflictError("That code is not correct.");
  return { accepted: true };
};

export const rejectViaLink: Api["rejectViaLink"] = async (token, input, meta) => {
  const data = parseInput(z.object({ name: text("Your name", 120, 2), reason: text("Reason", 1000, 3) }), input);
  const q0 = await findByToken(token);
  if (!q0 || !["APPROVED", "SENT"].includes(q0.status)) throw new ValidationError("This quotation can no longer be answered online.");
  const orgId = q0.organizationId as string;
  const partyName = (await partiesById(orgId)).get(q0.partyId)?.name ?? "Client";
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(qRef(orgId, q0.id));
    if (!["APPROVED", "SENT"].includes(snap.get("status"))) throw new ValidationError("This quotation can no longer be answered online.");
    tx.update(snap.ref, { status: "REJECTED", rejectedAt: nowTs(), rejectionReason: `${data.reason} — ${data.name}`, version: FieldValue.increment(1), updatedAt: nowTs() });
    auditTx(tx, { organizationId: orgId, actorId: null, action: "quotation.client_rejected", entityType: "client_quotation", entityId: q0.id, projectId: q0.projectId, summary: `Client declined ${q0.number} online — ${data.name}: ${data.reason} (IP ${meta.ip ?? "unknown"})` });
    notifyTx(tx, orgId, [q0.createdById], { type: "quotation", title: `${partyName} declined quotation ${q0.number}`, link: `/quotations/${q0.id}` });
  });
};

// ─────────────────────────── Read ───────────────────────────

const displayStatusOf = (q: DocumentData) => {
  if (["APPROVED", "SENT"].includes(q.status) && isExpired(q.validUntil)) return "EXPIRED";
  if (q.status === "SENT" && q.viewedAt) return "VIEWED";
  return q.status;
};

export const getQuotation: Api["getQuotation"] = async (actor, id) => {
  requirePermission(actor, "so.view");
  const d = await loadScoped(actor, id);
  const orgId = actor.organizationId;
  const [view, user, revSnap, soSnap] = await Promise.all([publicView(d), userRefs(orgId), col(orgId, COL.quotationRevisions).where("quotationId", "==", id).get(), d.convertedSoId ? ref(orgId, COL.salesOrders, d.convertedSoId).get() : Promise.resolve(null)]);
  const manage = can(actor, "so.manage") || can(actor, "so.approve");
  return {
    q: {
      ...view,
      revisions: revSnap.docs.map((r) => ({ id: r.id, quotationId: id, revision: r.get("revision"), snapshot: r.get("snapshot"), reason: r.get("reason") ?? null, createdById: r.get("createdById"), createdAt: toDateReq(r.get("createdAt")) })).sort((a, b) => b.revision - a.revision),
      createdBy: user(d.createdById),
      submittedBy: user(d.submittedById),
      approvedBy: user(d.approvedById),
      convertedSo: soSnap?.exists ? { id: soSnap.id, number: soSnap.get("number"), status: soSnap.get("status") } : null,
      taxable: dec.money(d.taxable),
      taxAmount: dec.money(d.taxAmount),
      roundOff: dec.money(d.roundOff),
      total: dec.money(d.total),
      lines: view.lines.map((l) => ({ ...l, quantity: l.quantity.toFixed(3).replace(/\.?0+$/, "") || "0", rate: l.rate.toFixed(4).replace(/\.?0+$/, "") || "0", discountPct: l.discountPct.toFixed(2), gstRate: l.gstRate.toFixed(2), taxable: l.taxable.toFixed(2), taxAmount: l.taxAmount.toFixed(2), total: l.total.toFixed(2) })),
      milestones: view.milestones.map((m) => ({ ...m, percent: m.percent?.toFixed(4).replace(/\.?0+$/, "") ?? null, amount: m.amount.toFixed(2), dueDate: m.dueDate?.toISOString().slice(0, 10) ?? null })),
    },
    displayStatus: displayStatusOf(d),
    expired: isExpired(d.validUntil),
    link: manage ? quotationLink(d.accessToken) : null,
    can: {
      edit: manage && d.status === "DRAFT",
      submit: manage && d.status === "DRAFT",
      approve: d.status === "PENDING_APPROVAL" && manage,
      approveBlockedReason: null as string | null,
      share: manage && ["APPROVED", "SENT"].includes(d.status),
      markSent: manage && d.status === "APPROVED",
      revise: manage && ["APPROVED", "SENT", "REJECTED"].includes(d.status),
      recordAcceptance: manage && ["APPROVED", "SENT"].includes(d.status),
      recordRejection: manage && ["APPROVED", "SENT"].includes(d.status),
      convert: manage && d.status === "ACCEPTED",
      duplicate: manage,
      cancel: manage && ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENT", "REJECTED"].includes(d.status),
    },
  } as unknown as Awaited<ReturnType<Api["getQuotation"]>>;
};

const listSchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  status: z.string().max(30).optional().catch(undefined),
  projectId: z.string().uuid().optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(100).catch(20).default(20),
});

export const listQuotations: Api["listQuotations"] = async (actor, raw) => {
  requirePermission(actor, "so.view");
  const p = listSchema.parse(raw ?? {});
  const orgId = actor.organizationId;
  const q = p.projectId ? col(orgId, COL.clientQuotations).where("projectId", "==", p.projectId) : col(orgId, COL.clientQuotations);
  const [snap, visible, parties, projectOf] = await Promise.all([q.get(), requiredScopeFilter(actor), partiesById(orgId), projectRefs(orgId)]);
  const base = snap.docs.map((d) => ({ ...d.data(), id: d.id }) as D).filter((r) => visible(r.projectId));
  const needle = p.q?.toLocaleLowerCase("en-IN");
  const rows = base
    .filter((r) => !needle || [r.number, r.subject, parties.get(r.partyId)?.name].some((x) => String(x ?? "").toLocaleLowerCase("en-IN").includes(needle)))
    .filter((r) => {
      switch (p.status) {
        case undefined:
        case "":
        case "ALL":
          return true;
        case "EXPIRED":
          return ["APPROVED", "SENT"].includes(r.status) && isExpired(r.validUntil);
        case "VIEWED":
          return r.status === "SENT" && !!r.viewedAt && !isExpired(r.validUntil);
        case "SENT":
          return r.status === "SENT" && !r.viewedAt && !isExpired(r.validUntil);
        default:
          return r.status === p.status;
      }
    })
    .sort((a, b) => toDateReq(b.createdAt).getTime() - toDateReq(a.createdAt).getTime());
  const counts: Record<string, number> = {};
  for (const r of base) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return {
    rows: paginate(rows, p.page, p.pageSize).map((r) => {
      const pr = projectOf(r.projectId);
      return { id: r.id, number: r.number, revision: r.revision ?? 0, subject: str(r.subject), party: parties.get(r.partyId)?.name ?? r.partyName ?? "—", project: { id: r.projectId, code: pr?.code ?? r.projectCode ?? "" }, quoteDate: toDateReq(r.quoteDate).toISOString(), validUntil: toDate(r.validUntil)?.toISOString() ?? null, total: dec.money(r.total), status: displayStatusOf(r) };
    }),
    total: rows.length,
    page: p.page,
    pageSize: p.pageSize,
    counts,
  } as Awaited<ReturnType<Api["listQuotations"]>>;
};

export const quotationAccess: Api["quotationAccess"] = async (actor, id) => {
  if (!can(actor, "so.view")) return null;
  const r = await loadScoped(actor, id).catch(() => null);
  if (!r) return null;
  return { projectId: r.projectId, label: r.number, canView: true, canUpload: can(actor, "so.manage") || can(actor, "so.approve"), locked: ["CONVERTED", "CANCELLED"].includes(r.status) };
};

export const listPaymentTemplates: Api["listPaymentTemplates"] = async (actor) => {
  const snap = await col(actor.organizationId, COL.paymentTermTemplates).get();
  return snap.docs
    .map((d) => ({ id: d.id, name: d.get("name") as string, milestones: (Array.isArray(d.get("milestones")) ? d.get("milestones") : []) as MilestoneInput[] }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 100);
};

/** Organisation payment template (upsert by name; name guarded by the doc id = name key). */
export const savePaymentTemplate: Api["savePaymentTemplate"] = async (actor, data) => {
  const orgId = actor.organizationId;
  const id = createHash("sha256").update(data.name.trim().toLocaleLowerCase("en-IN")).digest("hex").slice(0, 32);
  const r = ref(orgId, COL.paymentTermTemplates, id);
  await adminDb().runTransaction(async (tx) => {
    const s = await tx.get(r);
    if (s.exists) tx.update(r, { milestones: data.milestones, updatedAt: nowTs() });
    else tx.create(r, { organizationId: orgId, name: data.name, milestones: data.milestones, createdAt: nowTs() });
  });
  return { id, name: data.name };
};

export { decP };
