-- Neutral naming for externally made invoices (no product names in the database). Pure renames: no data changes.
ALTER TYPE "InvoiceSource" RENAME VALUE 'TALLY' TO 'EXTERNAL';
ALTER TABLE "client_invoices" RENAME CONSTRAINT "client_invoices_tally_check" TO "client_invoices_external_check";
ALTER INDEX "client_invoices_tally_number_key" RENAME TO "client_invoices_external_number_key";
UPDATE "attachments" SET "category" = 'INVOICE_RECORD_FILE' WHERE "category" = 'TALLY_INVOICE';
