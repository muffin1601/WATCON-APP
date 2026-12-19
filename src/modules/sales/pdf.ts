import "server-only";
import type { ExtraDiscount } from "./sales-order.shared";
import type { PdfColumn, PdfDoc } from "@/components/documents/pdf/types";
import { formatDate } from "@/lib/format";
import { stateName } from "@/lib/gst";
import { addMoney, amountInWords, lineAmounts, subMoney } from "@/lib/money";
import type { Actor } from "@/lib/permissions/definitions";
import { addressPanel, docState, isZero, loadPdfOrg, partyPanel, pct, projectLabel, qty, rate, rs, signDate, taxByRate, termsSection } from "@/modules/documents/pdf-kit";
import { loadParty } from "@/modules/documents/pdf-models";
import { addressLine } from "@/modules/parties/addresses";
import { getClientPo } from "./client-po";
import { getRaBill } from "./ra-bill";
import { getSalesOrder } from "./sales-order";

const priced: PdfColumn[] = [
  { key: "n", label: "S.No", width: 4.5, align: "center" },
  { key: "item", label: "Description", width: 37 },
  { key: "hsn", label: "HSN/SAC", width: 9 },
  { key: "qty", label: "Qty", width: 8, align: "right" },
  { key: "unit", label: "Unit", width: 6 },
  { key: "rate", label: "Rate (₹)", width: 11, align: "right" },
  { key: "gst", label: "GST", width: 6, align: "right" },
  { key: "amt", label: "Amount (₹)", width: 13, align: "right" },
];

/** "IGST" for an inter-state bill (place of supply in another state), else "CGST + SGST". */
export const gstLabel = (bill: { taxMode?: string | null }) => (bill.taxMode === "INTER" ? "IGST" : "CGST + SGST");

/** A payment-term instalment row: its share and the value it is taken of (no quantities). */
function termRow(l: { ref: { lineNo: number; description: string }; gstRate: string; claimedAmount: string; certifiedAmount: string | null; certifiedQty: string | null }) {
  return { n: l.ref.lineNo >= 10000 ? "—" : String(l.ref.lineNo), item: { text: l.ref.description, sub: `Payment term · GST ${pct(l.gstRate)}` }, unit: "—", contract: "—", deliv: "—", prev: "—", claim: "—", cum: "—", cert: l.certifiedQty ? (Number(l.certifiedQty) >= 1 ? "Yes" : `${Math.round(Number(l.certifiedQty) * 100)}%`) : "—", rate: "—", amt: rate(l.certifiedAmount ?? l.claimedAmount) };
}

const sections = (...s: (PdfDoc["sections"] extends (infer T)[] | undefined ? T | null | false : never)[]) => s.filter(Boolean) as NonNullable<PdfDoc["sections"]>;

// ───────────── Client PO (contract) ─────────────
export async function clientPoPdf(actor: Actor, id: string): Promise<PdfDoc> {
  const { cpo } = await getClientPo(actor, id);
  const [org, party] = await Promise.all([loadPdfOrg(actor.organizationId), loadParty(actor.organizationId, cpo.partyId)]);
  return {
    docType: "CPO",
    title: "Client Purchase Order",
    number: cpo.number,
    revision: cpo.revision || null,
    date: formatDate(cpo.poDate),
    dateLabel: "PO date",
    ...docState(cpo.status),
    org,
    panels: [
      partyPanel("Client", party ?? cpo.party),
      { title: "Contract", heading: `Client PO ${cpo.clientPoNumber}`, fields: [{ label: "Project", value: projectLabel(cpo.project), strong: true }, { label: "Period", value: `${formatDate(cpo.startDate)} – ${formatDate(cpo.endDate)}` }] },
    ],
    facts: [
      { label: "Contract value", value: rs(cpo.total), strong: true },
      { label: "Retention", value: pct(cpo.retentionPct) },
      { label: "Advance", value: isZero(cpo.advanceAmount) ? null : `${rs(cpo.advanceAmount)} (recovery ${pct(cpo.advanceRecoveryPct)})` },
      { label: "Payment terms", value: cpo.paymentTerms },
    ],
    tableTitle: "Scope / bill of quantities",
    columns: priced,
    rows: cpo.lines.map((l) => ({ n: String(l.lineNo), item: { text: l.description, sub: l.boqRef ? `BOQ ${l.boqRef}` : null }, hsn: l.hsnSac ?? "", qty: qty(l.quantity), unit: l.unit, rate: rate(l.rate), gst: pct(l.gstRate), amt: rate(l.taxable) })),
    totals: [{ label: "Taxable value", value: rs(cpo.taxable) }, { label: "GST", value: rs(cpo.taxAmount) }, { label: "Contract value", value: rs(cpo.total), kind: "grand" }],
    amountInWords: amountInWords(cpo.total),
    taxSummary: taxByRate(cpo.lines),
    sections: sections(cpo.scope ? { title: "Scope of work", body: cpo.scope } : null, termsSection("Notes", cpo.notes)),
    signatures: [
      { label: "Prepared by", name: cpo.createdBy.fullName, date: signDate(cpo.createdAt) },
      { label: "Approved by", name: cpo.approvedBy?.fullName ?? null, date: signDate(cpo.approvedAt), note: cpo.approvedBy ? "Approved in ERP" : null, company: true },
    ],
  };
}

// ───────────── Sales order ─────────────
export async function salesOrderPdf(actor: Actor, id: string): Promise<PdfDoc> {
  const { so } = await getSalesOrder(actor, id);
  const [org, party] = await Promise.all([loadPdfOrg(actor.organizationId), loadParty(actor.organizationId, so.partyId)]);
  return {
    docType: "SO",
    title: "Sales Order",
    number: so.number,
    revision: so.revision || null,
    date: formatDate(so.orderDate),
    dateLabel: "Order date",
    ...docState(so.status),
    org,
    // Bill to / ship to are the copies frozen on the order. Orders made before the address book have none: they show
    // the client's registered address and the typed delivery address, as before.
    panels: [
      so.billTo ? addressPanel("Bill to", so.billTo) : partyPanel("Bill to", party ?? so.party),
      so.shipTo
        ? addressPanel("Ship to", so.shipTo, { gstin: false, extra: [{ label: "Project", value: projectLabel(so.project) }, { label: "Client PO", value: so.clientPo ? `${so.clientPo.clientPoNumber} (${so.clientPo.number})` : null }] })
        : { title: "Ship to", heading: projectLabel(so.project), lines: [so.deliveryAddress ?? so.project.siteAddress], fields: [{ label: "Client PO", value: so.clientPo ? `${so.clientPo.clientPoNumber} (${so.clientPo.number})` : null }] },
    ],
    facts: [
      { label: "Delivery by", value: formatDate(so.deliveryDate), strong: true },
      { label: "Place of supply", value: so.placeOfSupply ? `${stateName(so.placeOfSupply)} (${so.placeOfSupply})` : null },
      { label: "Payment terms", value: so.paymentTerms },
      { label: "Order value", value: rs(so.total) },
    ],
    tableTitle: "Order items",
    columns: soColumns(so.lines),
    // Disc and Amount show the line's own discount; an extra discount on the order is its own row in the totals.
    rows: so.lines.map((l) => ({ n: String(l.lineNo), item: soItemCell(l), hsn: l.hsnSac ?? "", qty: qty(l.quantity), unit: l.unit, rate: rate(l.rate), disc: isZero(l.itemDiscountPct) ? "—" : pct(l.itemDiscountPct), gst: pct(l.gstRate), amt: rate(ownValue(l)) })),
    totals: [...soBuildUp(so.lines, so.extraDiscount), { label: "Taxable value", value: rs(so.taxable) }, { label: "GST", value: rs(so.taxAmount) }, { label: "Order total", value: rs(so.total), kind: "grand" }],
    amountInWords: amountInWords(so.total),
    taxSummary: taxByRate(so.lines),
    sections: sections(termsSection("Delivery schedule", so.deliverySchedule), termsSection("Billing schedule", so.billingSchedule), termsSection("Notes", so.notes)),
    signatures: [
      { label: "Prepared by", name: so.createdBy.fullName, date: signDate(so.createdAt) },
      { label: "Approved by", name: so.approvedBy?.fullName ?? null, date: signDate(so.approvedAt), note: so.approvedBy ? "Approved in ERP" : null, company: true },
      { label: "Client acceptance", note: "Sign & stamp" },
    ],
  };
}

/** Item cell: description, with the part and the allowed brands ("Make: Audco (L&T) / Advance") underneath. */
function soItemCell(l: { description: string; part: string | null; allowedBrands: string[] }) {
  const sub = [l.part, l.allowedBrands.length ? `Make: ${l.allowedBrands.join(" / ")}` : null].filter(Boolean).join(" · ");
  return sub ? { text: l.description, sub } : l.description;
}

type SoPdfLine = { part: string | null; quantity: string; rate: string; discountPct: string; itemDiscountPct: string; taxable: string; installBasis: string | null; installValue: string | null };

/** Line value after its own discount (before any extra discount on the order). */
const ownValue = (l: SoPdfLine) => lineAmounts({ qty: l.quantity, rate: l.rate, discountPct: l.itemDiscountPct, gstRate: "0" }, "INTER").taxable;

/** Adds a Disc column only when some line has a discount. */
function soColumns(lines: SoPdfLine[]): PdfColumn[] {
  if (lines.every((l) => isZero(l.itemDiscountPct))) return priced;
  return priced.flatMap((c) => (c.key === "item" ? [{ ...c, width: 32 }] : c.key === "gst" ? [{ key: "disc", label: "Disc", width: 5, align: "right" as const }, c] : [c]));
}

/** Part totals and total → less line discounts → less extra discount → after discount → installation (only the rows that apply). */
function soBuildUp(lines: SoPdfLine[], extra: ExtraDiscount | null): NonNullable<PdfDoc["totals"]> {
  const supply = lines.filter((l) => l.installBasis !== "ORDER_PERCENT");
  const inst = lines.find((l) => l.installBasis === "ORDER_PERCENT");
  const gross = (l: SoPdfLine) => lineAmounts({ qty: l.quantity, rate: l.rate, discountPct: "0", gstRate: "0" }, "INTER").gross;
  const byPart = new Map<string, string>();
  for (const l of supply) byPart.set(l.part || "Other", addMoney(byPart.get(l.part || "Other") ?? "0.00", gross(l)));
  const total = addMoney("0.00", ...supply.map(gross));
  const afterOwn = addMoney("0.00", ...supply.map(ownValue));
  const after = addMoney("0.00", ...supply.map((l) => l.taxable));
  const lineDisc = subMoney(total, afterOwn);
  const extraDisc = subMoney(afterOwn, after);
  const out: NonNullable<PdfDoc["totals"]> = [];
  if (supply.some((l) => l.part)) for (const [k, v] of byPart) out.push({ label: k, value: rs(v), kind: "info" });
  if (!isZero(subMoney(total, after)) || inst) {
    out.push({ label: "Total", value: rs(total) });
    if (!isZero(lineDisc)) out.push({ label: extraDisc && !isZero(extraDisc) ? "Less line discounts" : "Less discount", value: `- ${rs(lineDisc)}`, kind: "deduction" });
    if (!isZero(extraDisc)) out.push({ label: extra?.mode === "PERCENT" ? `Less extra discount @${Number(extra.value)}%` : "Less extra discount", value: `- ${rs(extraDisc)}`, kind: "deduction" });
    if (!isZero(subMoney(total, after))) out.push({ label: "Total after discount", value: rs(after) });
    if (inst) out.push({ label: `Drawings, installation, testing & commissioning @${Number(inst.installValue)}%`, value: rs(inst.taxable) });
  }
  return out;
}

// ───────────── Running account bill ─────────────
export async function raBillPdf(actor: Actor, id: string): Promise<PdfDoc> {
  const { bill, payments } = await getRaBill(actor, id);
  const [org, party] = await Promise.all([loadPdfOrg(actor.organizationId), loadParty(actor.organizationId, bill.partyId)]);
  const so = bill.basis === "SO";
  const st = bill.statement;
  const deductions = [
    { label: `Less retention (${pct(bill.retentionPct)})`, v: bill.retentionAmount },
    { label: "Less advance recovery", v: bill.advanceRecovery },
    { label: "Less other deductions", v: bill.otherDeductions },
  ].filter((d) => !isZero(d.v));
  // The field label already says "Sales order" / "Client PO": the value is just the reference.
  const contractRef = bill.clientPo ? `${bill.clientPo.clientPoNumber} (${bill.clientPo.number})` : bill.salesOrder ? bill.salesOrder.number : null;
  return {
    docType: "RAB",
    title: so ? `Running Bill${bill.isFinal ? " (Final)" : ""}` : "Running Account Bill",
    number: bill.number,
    date: formatDate(bill.billDate),
    dateLabel: "Bill date",
    ...docState(bill.status),
    org,
    orientation: "landscape",
    panels: [
      // Bill to is the copy frozen on the bill; bills made before the address book use the registered address.
      bill.billTo ? addressPanel("Bill to", bill.billTo) : partyPanel("Bill to", party ?? bill.party),
      {
        title: "Contract",
        heading: `Running bill no. ${bill.raNumber}${bill.isFinal ? " — final bill" : ""}`,
        fields: [
          { label: "Project", value: projectLabel(bill.project), strong: true },
          { label: so ? "Sales order" : "Client PO", value: contractRef },
          // Client PO is optional on a sales-order bill: printed only as a reference when one is linked.
          ...(so && bill.salesOrder?.clientPo ? [{ label: "Client PO (ref.)", value: `${bill.salesOrder.clientPo.clientPoNumber} (${bill.salesOrder.clientPo.number})` }] : []),
          { label: "Period", value: `${formatDate(bill.periodFrom)} – ${formatDate(bill.periodTo)}` },
          { label: "Ship to", value: bill.shipTo ? `${bill.shipTo.name}, ${addressLine(bill.shipTo)}` : null },
          { label: "Place of supply", value: bill.placeOfSupply ? `${stateName(bill.placeOfSupply)} (${bill.placeOfSupply})` : null },
          { label: "Client certificate", value: bill.clientCertRef ? `${bill.clientCertRef} · ${formatDate(bill.clientCertDate)}` : null },
        ],
      },
    ],
    // Cumulative statement (sales-order bills): previous + this bill = cumulative; what is owed in total.
    facts: so
      ? [
          { label: bill.billingMethod === "TERMS" ? "Previously billed value" : "Previous material value", value: rs(st.previousValue) },
          { label: bill.billingMethod === "TERMS" ? "This bill value" : "New material value", value: rs(st.currentValue) },
          { label: "Cumulative value", value: rs(st.cumulativeValue), strong: true },
          { label: "Previously billed", value: rs(st.previousBilled) },
          { label: "Received to date", value: rs(st.receivedToDate) },
          { label: "Previous outstanding", value: rs(st.previousOutstanding) },
          ...(payments && !isZero(payments.advanceHeld) ? [{ label: "Client advance held", value: rs(payments.advanceHeld), strong: true }] : []),
        ]
      : undefined,
    tableTitle: so ? (bill.billingMethod === "TERMS" ? "Payment milestones claimed on this bill" : bill.lines.every((l) => l.ref.kind === "TERM") ? "Advance (payment milestones)" : "Material, services & installation (previous / this bill / cumulative)") : "Measurement & billing (quantities)",
    columns: [
      { key: "n", label: "S.No", width: 4, align: "center" },
      { key: "item", label: so ? "Item" : "Contract item", width: 28 },
      { key: "unit", label: "Unit", width: 5 },
      { key: "contract", label: so ? "Order qty" : "Contract qty", width: 7.5, align: "right" },
      ...(so ? [{ key: "deliv", label: "Delivered", width: 7.5, align: "right" as const }] : []),
      { key: "prev", label: "Previous", width: 7.5, align: "right" },
      { key: "claim", label: "This bill", width: 7.5, align: "right" },
      { key: "cum", label: "Cumulative", width: 8, align: "right" },
      { key: "cert", label: "Certified", width: 7.5, align: "right" },
      { key: "rate", label: "Rate (₹)", width: 8.5, align: "right" },
      { key: "amt", label: "This bill (₹)", width: 10, align: "right" },
    ],
    rows: bill.lines.map((l) => l.ref.kind === "TERM" ? termRow(l) : ({
      n: String(l.ref.lineNo),
      item: { text: l.ref.description, sub: [l.ref.kind === "SERVICE" ? "Service" : l.ref.kind === "INSTALLATION" ? "Installation" : null, l.measurementRef ? `MB ref: ${l.measurementRef}` : null, `GST ${pct(l.gstRate)}`].filter(Boolean).join(" · ") },
      unit: l.ref.unit,
      contract: qty(l.contractQty),
      deliv: l.ref.kind === "MATERIAL" ? qty(l.deliveredQty) : "—",
      prev: qty(l.prevCertifiedQty),
      claim: qty(l.claimedQty),
      cum: qty(l.cumulativeQty),
      cert: l.certifiedQty ? qty(l.certifiedQty) : "—",
      rate: rate(l.rate),
      amt: rate(l.certifiedAmount ?? l.claimedAmount),
    })),
    totals: [
      { label: bill.certified ? "Certified value (this bill)" : "Value (this bill)", value: rs(bill.gross) },
      { label: gstLabel(bill), value: rs(bill.gstAmount) },
      ...(!isZero(bill.advanceRecoveryGst) ? [{ label: `GST not charged on the advance recovered (already charged on the advance bill): ${rs(bill.advanceRecoveryGst)}`, value: "", kind: "info" as const }] : []),
      ...deductions.map((d) => ({ label: d.label, value: `- ${rs(d.v)}`, kind: "deduction" as const })),
      { label: so ? "Current new billing (net)" : "Net payable", value: rs(bill.netPayable), kind: "net" },
      ...(so && !isZero(bill.shortageCredit) ? [{ label: "Credit note required (shortage / damage)", value: `- ${rs(bill.shortageCredit)}`, kind: "deduction" as const }] : []),
      // Unpaid earlier bills (sales-order and contract bills alike) are carried into this bill's total payable.
      ...(!isZero(st.previousOutstanding) || (so && !isZero(bill.shortageCredit))
        ? [
            { label: "Add: previous outstanding", value: rs(st.previousOutstanding), kind: "info" as const },
            { label: "Total payable", value: rs(st.totalPayable), kind: "grand" as const },
          ]
        : []),
    ],
    amountInWords: amountInWords(so || !isZero(st.previousOutstanding) ? st.totalPayable : bill.netPayable),
    sections: sections(
      so && bill.previousBills.length > 0
        ? { title: "Previous running bills (status today)", items: bill.previousBills.map((p) => `RA-${p.raNumber} ${p.number} (${formatDate(p.billDate)}): billed ${rs(p.netPayable)}, received ${rs(p.received)}, outstanding ${rs(p.outstanding)}`) }
        : null,
      so
        ? {
            title: "How this bill is calculated",
            body:
              bill.billingMethod === "TERMS"
                ? "Payment-term instalments of the sales order that have fallen due and were not billed before: the advance on order approval, “on delivery” terms in proportion to the material delivered, other terms once reached — per item or on the order value, plus GST at each item's rate. Previous outstanding is shown for information only and is not billed again; payments received settle it."
                : `Material dispatched to site on delivery challans (and delivered directly to site), plus services, not billed before, at sales-order rates${bill.lines.some((l) => l.ref.kind === "TERM") ? ", and the advance due under the payment terms" : ""}. An advance billed earlier is recovered as a % of the delivered value, with its GST. Shortages or damage recorded later are deducted on the next bill. Previous outstanding is shown for information only and is not billed again; payments received settle it.`,
          }
        : null,
      bill.deductionNotes ? { title: "Deductions", body: bill.deductionNotes } : null,
      bill.remarks ? { title: "Remarks", body: bill.remarks } : null,
    ),
    signatures: [
      { label: "Prepared by", name: bill.createdBy.fullName, date: signDate(bill.createdAt) },
      { label: "Reviewed", name: bill.engineerCertifiedBy?.fullName ?? null, date: signDate(bill.engineerCertifiedAt), company: true },
      { label: "Client certification", name: bill.certifiedBy?.fullName ?? null, date: signDate(bill.clientCertDate), note: bill.clientCertRef ? `Certificate ${bill.clientCertRef}` : "Name, sign & stamp" },
    ],
  };
}

// ───────────── Client quotation ─────────────
export async function quotationPdf(actor: Actor, id: string): Promise<PdfDoc> {
  const { getQuotation } = await import("./quotation");
  const { q, displayStatus } = await getQuotation(actor, id);
  const [org, party] = await Promise.all([loadPdfOrg(actor.organizationId), loadParty(actor.organizationId, q.partyId)]);
  const intra = q.taxMode === "INTRA";
  const { TRIGGERS } = await import("@/modules/commercial/payment-terms");
  const trig = (t: string) => (TRIGGERS as Record<string, string>)[t] ?? t;
  const st = docState(q.status, { label: displayStatus === "VIEWED" ? "Viewed" : displayStatus === "EXPIRED" ? "Expired" : undefined });
  return {
    docType: "QT",
    title: "Quotation",
    number: q.number,
    revision: q.revision || null,
    date: formatDate(q.quoteDate),
    dateLabel: "Date",
    ...st,
    // A quotation is an offer: approved / sent / accepted versions are final; drafts are marked.
    watermark: displayStatus === "EXPIRED" ? "EXPIRED" : st.watermark,
    final: ["APPROVED", "SENT", "ACCEPTED", "CONVERTED"].includes(q.status) && displayStatus !== "EXPIRED",
    org,
    panels: [
      partyPanel("Quotation to", party ?? q.party),
      { title: "Project", heading: projectLabel(q.project), lines: [q.project.siteAddress], fields: [{ label: "Subject", value: q.subject, strong: true }] },
    ],
    facts: [
      { label: "Valid until", value: formatDate(q.validUntil), strong: true },
      { label: "Tax", value: intra ? "CGST + SGST" : "IGST" },
      { label: "Place of supply", value: q.placeOfSupply ? `${stateName(q.placeOfSupply)} (${q.placeOfSupply})` : null },
      { label: "Quotation value", value: rs(q.total), strong: true },
    ],
    tableTitle: "Items & services",
    columns: [
      { key: "n", label: "S.No", width: 4.5, align: "center" },
      { key: "item", label: "Description", width: 34 },
      { key: "hsn", label: "HSN/SAC", width: 9 },
      { key: "qty", label: "Qty", width: 7.5, align: "right" },
      { key: "unit", label: "Unit", width: 6 },
      { key: "rate", label: "Rate (₹)", width: 10.5, align: "right" },
      { key: "disc", label: "Disc", width: 5.5, align: "right" },
      { key: "gst", label: "GST", width: 5.5, align: "right" },
      { key: "amt", label: "Amount (₹)", width: 12.5, align: "right" },
    ],
    rows: q.lines.map((l) => ({ n: String(l.lineNo), item: { text: l.description, sub: l.brand ? `Make: ${l.brand}` : null }, hsn: l.hsnSac ?? "", qty: qty(l.quantity), unit: l.unit, rate: rate(l.rate), disc: isZero(l.discountPct) ? "—" : pct(l.discountPct), gst: pct(l.gstRate), amt: rate(l.taxable) })),
    totals: [
      { label: "Taxable value", value: rs(q.taxable) },
      { label: intra ? "CGST + SGST" : "IGST", value: rs(q.taxAmount) },
      ...(isZero(q.roundOff) ? [] : [{ label: "Round off", value: rs(q.roundOff) }]),
      { label: "Quotation total", value: rs(q.total), kind: "grand" as const },
    ],
    amountInWords: amountInWords(q.total),
    taxSummary: taxByRate(q.lines),
    sections: sections(
      {
        title: "Payment terms",
        items: [
          ...q.milestones.map((m) => `${m.label} — ${m.basis === "PERCENT" && m.percent ? `${m.percent}% · ` : ""}${rs(m.amount)} (${trig(m.trigger).toLowerCase()}${m.dueDate ? `, ${formatDate(m.dueDate)}` : ""}${m.days !== null ? `, ${m.days} days` : ""})`),
          ...(q.paymentTermsText ? [q.paymentTermsText] : []),
        ],
      },
      termsSection("Delivery terms", q.deliveryTerms),
      termsSection("Terms & conditions", q.terms),
      q.status === "ACCEPTED" || q.status === "CONVERTED" ? { title: "Acceptance", body: `Accepted by ${q.acceptedByName ?? "the client"}${q.acceptedByRole ? `, ${q.acceptedByRole}` : ""} on ${formatDate(q.acceptedAt)} (${q.acceptanceMethod === "CLIENT_LINK_OTP" ? "verified online" : "recorded by staff"}).` } : null,
    ),
    signatures: [
      { label: "Prepared by", name: q.createdBy.fullName, date: signDate(q.createdAt) },
      { label: "For the company", name: q.approvedBy?.fullName ?? null, date: signDate(q.approvedAt), note: q.approvedBy ? "Approved in ERP" : null, company: true },
      { label: "Client acceptance", name: q.acceptedByName ?? null, date: signDate(q.acceptedAt), note: q.acceptedByName ? null : "Name, sign, stamp & date" },
    ],
  };
}
