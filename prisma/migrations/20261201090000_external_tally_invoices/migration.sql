-- External Tally invoice register (2026-12-01). WATCON no longer generates official invoices: invoices are made
-- in Tally and only recorded here. Additive and non-destructive: every existing invoice is back-filled as
-- source = 'WATCON' (legacy) and keeps its number, amounts, payments and allocations.

CREATE TYPE "InvoiceSource" AS ENUM ('WATCON', 'TALLY');
CREATE TYPE "ExternalInvoiceBasis" AS ENUM ('RUNNING_BILL', 'ADVANCE', 'MILESTONE', 'OTHER');
CREATE TYPE "PurchasePurpose" AS ENUM ('PROJECT', 'WAREHOUSE', 'OFFICE');

ALTER TABLE "client_invoices"
  ADD COLUMN "source" "InvoiceSource" NOT NULL DEFAULT 'WATCON',
  ADD COLUMN "financial_year" TEXT,
  ADD COLUMN "external_basis" "ExternalInvoiceBasis",
  ADD COLUMN "other_adjustments" DECIMAL(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN "discrepancy_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN "reconciliation_note" TEXT,
  ADD COLUMN "reconciled_by_id" UUID,
  ADD COLUMN "reconciled_at" TIMESTAMP(3),
  ADD COLUMN "external_ref" TEXT,
  ADD COLUMN "external_ref_year" TEXT,
  ADD COLUMN "external_total" DECIMAL(18,2),
  ADD COLUMN "external_linked_by_id" UUID,
  ADD COLUMN "external_linked_at" TIMESTAMP(3),
  ADD COLUMN "idempotency_key" TEXT;

ALTER TABLE "client_invoices" ADD CONSTRAINT "client_invoices_reconciled_by_id_fkey" FOREIGN KEY ("reconciled_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "client_invoices" ADD CONSTRAINT "client_invoices_external_linked_by_id_fkey" FOREIGN KEY ("external_linked_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "client_invoices_organization_id_idempotency_key_key" ON "client_invoices"("organization_id", "idempotency_key");
CREATE INDEX "client_invoices_so_id_idx" ON "client_invoices"("so_id");

-- A Tally record carries the Tally details; a legacy record never does.
ALTER TABLE "client_invoices" ADD CONSTRAINT "client_invoices_tally_check"
  CHECK ("source" = 'WATCON' OR ("financial_year" IS NOT NULL AND "external_basis" IS NOT NULL AND "kind" = 'TAX_INVOICE'));

-- Numbers: WATCON numbers stay unique per organisation; a Tally number is unique per organisation +
-- financial year among live (not cancelled) records, case-insensitive. Hand-written partial indexes — keep them.
DROP INDEX "client_invoices_organization_id_number_key";
CREATE UNIQUE INDEX "client_invoices_watcon_number_key" ON "client_invoices"("organization_id", "number") WHERE "source" = 'WATCON';
CREATE UNIQUE INDEX "client_invoices_tally_number_key" ON "client_invoices"("organization_id", "financial_year", upper("number")) WHERE "source" = 'TALLY' AND "status" <> 'CANCELLED';
-- A verified Tally reference on a legacy invoice is unique the same way.
CREATE UNIQUE INDEX "client_invoices_external_ref_key" ON "client_invoices"("organization_id", "external_ref_year", upper("external_ref")) WHERE "external_ref" IS NOT NULL AND "status" <> 'CANCELLED';

CREATE TABLE "invoice_ra_allocations" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "ra_bill_id" UUID NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reversed_at" TIMESTAMP(3),
    CONSTRAINT "invoice_ra_allocations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "invoice_ra_allocations_amount_check" CHECK ("amount" > 0)
);
CREATE UNIQUE INDEX "invoice_ra_allocations_invoice_id_ra_bill_id_key" ON "invoice_ra_allocations"("invoice_id", "ra_bill_id");
CREATE INDEX "invoice_ra_allocations_ra_bill_id_idx" ON "invoice_ra_allocations"("ra_bill_id");
ALTER TABLE "invoice_ra_allocations" ADD CONSTRAINT "invoice_ra_allocations_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "invoice_ra_allocations" ADD CONSTRAINT "invoice_ra_allocations_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "client_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "invoice_ra_allocations" ADD CONSTRAINT "invoice_ra_allocations_ra_bill_id_fkey" FOREIGN KEY ("ra_bill_id") REFERENCES "ra_bills"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "invoice_ra_allocations" ADD CONSTRAINT "invoice_ra_allocations_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Legacy switch: internal invoice generation is off for every organisation (existing invoices untouched).
ALTER TABLE "org_settings" ADD COLUMN "internal_invoicing" BOOLEAN NOT NULL DEFAULT false;

-- Purchase purpose: back-filled from the project link; only PROJECT purchases reach project accounts.
ALTER TABLE "purchase_orders" ADD COLUMN "purpose" "PurchasePurpose" NOT NULL DEFAULT 'PROJECT';
UPDATE "purchase_orders" SET "purpose" = 'WAREHOUSE' WHERE "project_id" IS NULL;
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_purpose_check" CHECK (("project_id" IS NULL) = ("purpose" <> 'PROJECT'));
