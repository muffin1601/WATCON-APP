-- Client credit notes made outside WATCON are recorded here (2026-12-02): link to the final running bill whose
-- shortage / return they settle, and a per-company + financial-year unique credit note number. Additive.
ALTER TABLE "adjustment_notes" ADD COLUMN "ra_bill_id" UUID, ADD COLUMN "financial_year" TEXT;
ALTER TABLE "adjustment_notes" ADD CONSTRAINT "adjustment_notes_ra_bill_id_fkey" FOREIGN KEY ("ra_bill_id") REFERENCES "ra_bills"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "adjustment_notes_ra_bill_id_idx" ON "adjustment_notes"("ra_bill_id");
CREATE UNIQUE INDEX "adjustment_notes_client_ref_key" ON "adjustment_notes"("organization_id", "financial_year", upper("party_note_ref"))
  WHERE "party_role" = 'CLIENT' AND "status" <> 'CANCELLED' AND "party_note_ref" IS NOT NULL AND "financial_year" IS NOT NULL;
