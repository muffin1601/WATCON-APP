import type { Metadata } from "next";
import { projectCrumbs } from "@/components/projects/project-breadcrumbs";
import { InvoiceRecordForm } from "@/components/sales/invoice-record-form";
import { PageHeader } from "@/components/shared/page-header";
import { requirePagePermission } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { orNotFound } from "@/lib/pages";
import { todayString } from "@/modules/inventory/serialize";
import { invoiceRecordPrefill } from "@/modules/sales/invoice-record";

export const metadata: Metadata = { title: "Record invoice" };

const str = (v: string | string[] | undefined) => (typeof v === "string" && v ? v : null);

export default async function RecordInvoiceRecordPage({ searchParams }: PageProps<"/invoice-records/new">) {
  const user = await requirePagePermission("invoice.manage");
  const sp = await searchParams;
  const raBillId = str(sp.raBillId);
  let soId = str(sp.soId);
  // Opened from a running bill: its sales order.
  if (!soId && raBillId) soId = (await db.raBill.findFirst({ where: { id: raBillId, organizationId: user.organizationId }, select: { soId: true } }))?.soId ?? null;
  const data = await orNotFound(invoiceRecordPrefill(user, { projectId: str(sp.projectId), soId }));
  const project = data.order?.project ?? null;
  return (
    <>
      <PageHeader
        title="Record invoice"
        description="Invoices are made in your accounting software. Record the actual invoice here so it is linked to the order and its payments are tracked."
        breadcrumbs={[...projectCrumbs(project, "invoices", { label: "Invoice records", href: "/invoice-records" }), { label: "Record invoice" }]}
      />
      <InvoiceRecordForm
        key={data.order?.id ?? "none"}
        orders={data.orders}
        order={data.order}
        today={todayString()}
        preRaBillId={raBillId}
        preBasis={str(sp.basis)}
        canReconcile={"canReconcile" in data ? !!data.canReconcile : false}
        basePath="/invoice-records/new"
      />
    </>
  );
}
