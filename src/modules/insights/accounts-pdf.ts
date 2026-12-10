import "server-only";
import type { PdfDoc, PdfPanel } from "@/components/documents/pdf/types";
import { projectsById, usersById } from "@/lib/firebase/masters";
import { NotFoundError } from "@/lib/errors";
import { formatDate } from "@/lib/format";
import type { Actor } from "@/lib/permissions/definitions";
import { humanize, loadPdfOrg, projectLabel, rs } from "@/modules/documents/pdf-kit";
import { isClientTxn } from "./client-txn";
import { projectAccountsDashboard, projectTransactions } from "./project-accounts";

async function pdfProject(organizationId: string, projectId: string) {
  const p = (await projectsById(organizationId)).get(projectId);
  return p ? { code: p.code, name: p.name, siteAddress: p.siteAddress, status: p.status } : null;
}

async function pdfPreparer(actor: Actor): Promise<{ fullName: string } | null> {
  const u = (await usersById(actor.organizationId)).get(actor.id);
  return u ? { fullName: u.fullName } : null;
}

const FLOW: Record<string, string> = { IN: "In", OUT: "Out", NONE: "—" };

/**
 * Project client-account statement PDF: the same figures as the project Accounts tab — the client's contract,
 * running bills, payments and what is still to receive. Supplier purchases, material and profit are not included.
 * Needs `accounts.view` and project visibility (checked by the getters).
 */
export async function projectAccountsPdf(actor: Actor, projectId: string): Promise<PdfDoc> {
  const [{ client: c, ...extra }, allTxns, project, org] = await Promise.all([
    projectAccountsDashboard(actor, projectId),
    projectTransactions(actor, projectId, 500),
    pdfProject(actor.organizationId, projectId),
    loadPdfOrg(actor.organizationId),
  ]);
  const txns = allTxns.filter(isClientTxn).slice(0, 150);
  const preparer = await pdfPreparer(actor);
  if (!project) throw new NotFoundError("Project");
  const today = new Date();
  const figures = "figures" in extra && extra.figures ? extra.figures : null;
  const panels: PdfPanel[] = [
    { title: "Project", heading: projectLabel(project), lines: [project.siteAddress], fields: [{ label: "Status", value: humanize(project.status) }] },
    {
      title: "Client",
      heading: c?.clients.map((x) => x.name).join(", ") || "—",
      fields: c
        ? [
            { label: "Contract value", value: rs(c.contractValue) },
            { label: "Running bills", value: rs(c.runningBillTotal) },
            { label: "Client paid", value: rs(c.paymentReceived) },
            { label: "Outstanding on bills", value: rs(c.outstandingBilled), strong: true },
          ]
        : [],
    },
  ];
  return {
    docType: "ACC",
    title: "Client Account Statement",
    number: `${project.code}-ACC`,
    date: formatDate(today),
    dateLabel: "As on",
    status: { label: "Statement", tone: "neutral" },
    final: false,
    org,
    panels,
    facts: [
      ...(c
        ? [
            { label: "Running bills to client", value: rs(c.runningBillTotal) },
            { label: "Client received", value: rs(c.paymentReceived) },
            { label: "Client outstanding", value: rs(c.outstandingBilled), strong: true },
            { label: "Contract not yet billed", value: rs(c.unbilled) },
            { label: "Advance held", value: rs(c.clientAdvances) },
          ]
        : []),
      ...(figures
        ? [
            { label: "Tally invoice value (reference)", value: rs(figures.tallyInvoiceValue) },
            ...(figures.advanceInvoicedNotReceived !== "0.00" ? [{ label: "Advance invoiced — payment not received", value: rs(figures.advanceInvoicedNotReceived) }] : []),
          ]
        : []),
    ],
    tableTitle: "Client account history",
    columns: [
      { key: "date", label: "Date", width: 11, nowrap: true },
      { key: "kind", label: "Type", width: 24 },
      { key: "number", label: "Document", width: 22 },
      { key: "flow", label: "Flow", width: 7, align: "center" },
      { key: "amount", label: "Amount", width: 16, align: "right", nowrap: true },
      { key: "status", label: "Status", width: 20, nowrap: true },
    ],
    rows: txns.map((t) => ({ date: formatDate(t.date), kind: t.kind, number: t.number, flow: FLOW[t.flow] ?? "—", amount: t.amount === null ? "—" : rs(t.amount), status: humanize(t.status) })),
    emptyText: "No running bills or client payments recorded for this project yet.",
    totals: c
      ? [
          { label: "Contract value (incl. GST)", value: rs(c.contractValue), kind: "line" },
          { label: "Running bills to client", value: rs(c.runningBillTotal), kind: "line" },
          { label: "Received from client", value: rs(c.paymentReceived), kind: "deduction" },
          { label: "Client outstanding", value: rs(c.outstandingBilled), kind: "grand" },
          { label: "Advance held", value: rs(c.clientAdvances), kind: "info" },
          { label: "Remaining on contract", value: rs(c.remainingContract), kind: "info" },
        ]
      : [],
    sections: [
      {
        title: "Notes",
        items: [
          "Client payments settle certified running bills automatically, oldest first; a receipt marked as an advance is recovered on the running bills instead.",
          "Invoice records are references from the accounting software; only client payments count as money received.",
          `Prepared on ${formatDate(today)}; figures change as documents are approved.`,
        ],
      },
    ],
    signatures: [{ label: "Prepared by", name: preparer?.fullName ?? null }, { label: "Authorised signatory", company: true }],
  };
}
