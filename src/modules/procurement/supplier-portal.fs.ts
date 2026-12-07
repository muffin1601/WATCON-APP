import "server-only";
import { z } from "zod";
import type { DocumentData, DocumentSnapshot } from "firebase-admin/firestore";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { COL } from "@/lib/firebase/paths";
import { col, newId, nowTs, orgRef, toDateReq } from "@/lib/firebase/store";
import { parseInput } from "@/modules/commercial/core";
import { dec, itemBrandsById, projectRefs } from "@/modules/commercial/core.fs";
import { todayString } from "@/modules/inventory/serialize";
import { persistQuotationFs } from "./rfq.fs";
import { quotationSchema } from "./rfq.shared";
import type { Api } from "./supplier-portal.types";

/**
 * Supplier quote links on Firestore. The 64-hex token (one per invited supplier) is the only
 * credential; it is stored on the enquiry (`suppliers[].accessToken` + `supplierTokens[]`) and found
 * with a collection-group query — the organisation comes from the enquiry's path, never from input.
 */

const OPEN = ["DRAFT", "SENT", "RESPONSES_IN"];
const tokenSchema = z.string().regex(/^[a-f0-9]{64}$/);

async function findInvite(token: string): Promise<{ snap: DocumentSnapshot; orgId: string; rfq: DocumentData; invite: DocumentData } | null> {
  if (!tokenSchema.safeParse(token).success) return null;
  const q = await adminDb().collectionGroup(COL.rfqs).where("supplierTokens", "array-contains", token).limit(1).get();
  const snap = q.docs[0];
  if (!snap) return null;
  const orgId = snap.ref.parent.parent!.id;
  const rfq = snap.data();
  const invite = ((rfq.suppliers ?? []) as DocumentData[]).find((s) => s.accessToken === token);
  if (!invite) return null;
  return { snap, orgId, rfq, invite };
}

const day = (v: unknown) => (typeof v === "string" ? v : null);

export const getPortalQuote: Api["getPortalQuote"] = async (token) => {
  const found = await findInvite(token);
  if (!found) return null;
  const { snap, orgId, rfq, invite } = found;
  if (!invite.viewedAt) {
    await adminDb().runTransaction(async (tx) => {
      const cur = (await tx.get(snap.ref)).data()!;
      tx.update(snap.ref, { suppliers: ((cur.suppliers ?? []) as DocumentData[]).map((s) => (s.accessToken === token && !s.viewedAt ? { ...s, viewedAt: nowTs() } : s)) });
    });
  }
  const [org, names, proj, parties, current] = await Promise.all([
    orgRef(orgId).get(),
    itemBrandsById(orgId),
    projectRefs(orgId),
    col(orgId, COL.parties).doc(invite.partyId).get(),
    col(orgId, COL.supplierQuotations).where("rfqId", "==", snap.id).where("partyId", "==", invite.partyId).get(),
  ]);
  const cur = current.docs.filter((d) => ["RECEIVED", "AWARDED"].includes(d.get("status"))).sort((a, b) => toDateReq(b.get("createdAt")).getTime() - toDateReq(a.get("createdAt")).getTime())[0];
  const items = new Map([...names.values()].map((v) => [v.itemId, v.item]));
  const c = cur?.data();
  return {
    company: { name: org.get("name") ?? "", phone: org.get("phone") ?? null, email: org.get("email") ?? null },
    supplier: parties.get("name") ?? "",
    rfq: { number: rfq.number, title: rfq.title, project: proj(rfq.projectId)?.name ?? null, responseDue: day(rfq.responseDue), requiredBy: day(rfq.requiredBy), deliveryAddress: rfq.deliveryAddress ?? null, paymentTerms: rfq.paymentTerms ?? null, freightTerms: rfq.freightTerms ?? null, taxTerms: rfq.taxTerms ?? null, specifications: rfq.specifications ?? null },
    open: OPEN.includes(rfq.status) && c?.status !== "AWARDED",
    lines: ((rfq.lines ?? []) as DocumentData[])
      .sort((a, b) => a.lineNo - b.lineNo)
      .map((l) => ({
        id: l.id,
        name: items.get(l.itemId)?.name ?? "Item",
        unit: l.unit,
        quantity: dec.qty(l.quantity),
        requestedBrand: l.itemBrandId ? (names.get(l.itemBrandId)?.brand.name ?? null) : null,
        requestedBrandId: l.itemBrandId ?? null,
        acceptableBrands: l.acceptableBrands ?? null,
        specifications: l.specifications ?? null,
        brands: [...names.values()].filter((b) => b.itemId === l.itemId).sort((a, b) => a.brand.name.localeCompare(b.brand.name)).map((b) => ({ id: b.id, name: b.brand.name })),
      })),
    current: c
      ? {
          number: c.number,
          revision: c.revision,
          submittedAt: toDateReq(c.createdAt).toISOString(),
          supplierRef: c.supplierRef ?? "",
          validUntil: c.validUntil ?? "",
          deliveryDays: c.deliveryDays != null ? String(c.deliveryDays) : "",
          freight: dec.money(c.freight),
          freightGstRate: String(Number(dec.pct(c.freightGstRate ?? 0))),
          paymentTerms: c.paymentTerms ?? "",
          advancePct: c.advancePct != null ? String(Number(dec.pct(c.advancePct))) : "",
          creditDays: c.creditDays != null ? String(c.creditDays) : "",
          warranty: c.warranty ?? "",
          remarks: c.remarks ?? "",
          lines: ((c.lines ?? []) as DocumentData[]).map((l) => ({ rfqLineId: l.rfqLineId, itemBrandId: l.itemBrandId, quantity: dec.qty(l.quantity), rate: dec.rate(l.rate), discountPct: Number(dec.pct(l.discountPct ?? 0)).toFixed(2), gstRate: String(Number(dec.pct(l.gstRate ?? 0))), leadTimeDays: l.leadTimeDays != null ? String(l.leadTimeDays) : "", remarks: l.remarks ?? "", paymentTerms: l.paymentTerms ?? "" })),
        }
      : null,
  } as Awaited<ReturnType<Api["getPortalQuote"]>>;
};

const portalSchema = quotationSchema.omit({ rfqId: true, partyId: true, replacesId: true });

export const submitPortalQuote: Api["submitPortalQuote"] = async (token, input) => {
  const found = await findInvite(token);
  if (!found) throw new NotFoundError("Quote link");
  const { snap, orgId, rfq, invite } = found;
  if (!OPEN.includes(rfq.status)) throw new ValidationError("This enquiry is closed for quotations. Please contact the buyer.");
  const body = parseInput(portalSchema, { ...(input as object), quoteDate: todayString() });
  const party = await col(orgId, COL.parties).doc(invite.partyId).get();
  return adminDb().runTransaction(async (tx) => {
    const existing = await tx.get(col(orgId, COL.supplierQuotations).where("rfqId", "==", snap.id).where("partyId", "==", invite.partyId));
    const current = existing.docs.filter((d) => ["RECEIVED", "AWARDED"].includes(d.get("status"))).sort((a, b) => toDateReq(b.get("createdAt")).getTime() - toDateReq(a.get("createdAt")).getTime())[0];
    if (current?.get("status") === "AWARDED") throw new ValidationError("Your quotation has already been awarded and can no longer be changed.");
    const p = await persistQuotationFs(tx, { orgId, rfqId: snap.id, data: { ...body, rfqId: snap.id, partyId: invite.partyId, replacesId: current?.id ?? null }, createdById: rfq.createdById, actorId: null, viaPortal: true });
    p.write();
    // Last write of the enquiry: responded + shared via the link (keeps the status set by the quotation).
    const now = nowTs();
    tx.update(snap.ref, { suppliers: ((p.rfq.suppliers ?? []) as DocumentData[]).map((s) => (s.partyId === invite.partyId ? { ...s, status: "RESPONDED", sentAt: s.sentAt ?? now, sentVia: s.sentVia ?? "link" } : s)) });
    tx.create(col(orgId, COL.notifications).doc(newId()), { userId: rfq.createdById, type: "rfq_quote", title: `${party.get("name") ?? "A supplier"} ${current ? "revised their" : "sent a"} quotation for ${rfq.number}`, body: rfq.title, link: `/rate-enquiries/${snap.id}`, readAt: null, createdAt: now });
    return { number: p.number, revision: p.revision };
  });
};
