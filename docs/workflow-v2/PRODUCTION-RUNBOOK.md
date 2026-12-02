# Production runbook — Workflow v2 / invoice records (prepared 2026-12-02)

**Status: instructions only. Nothing here has been run against production.** Every command below must be run by the owner (or with the owner's explicit go-ahead), in this order, during a quiet period. The `.env` in this folder points at production — never run Prisma or the scripts without checking `DATABASE_URL` first.

## 1. What will change

Migrations that exist in the repo and are **not yet applied to production** (production was last migrated before Workflow v2 — confirm with `prisma migrate status`, see step 4):

| # | Migration | Nature |
|---|---|---|
| 1 | `20261126090000_workflow_v2_planning` | additive; SO line kind, general-stock requirements, PO/RFQ requirement links (back-filled) |
| 2 | `20261126120000_workflow_v2_site_issue` | additive; challan `client_key`, stock-txn evidence |
| 3 | `20261126150000_workflow_v2_running_bills` | additive; running bills on a sales order (client PO nullable) |
| 4 | `20261126170000_workflow_v2_client_payments` | additive; refunds on payments |
| 5 | `20261126190000_workflow_v2_supplier_accounts` | additive; supplier advance on a PO |
| 6 | `20261127100000_so_po_driven_payments` | additive; `payments.so_id` |
| 7 | `20261127120000_ra_shortage_credit` | additive; `ra_bills.shortage_credit` |
| 8 | `20261201090000_external_tally_invoices` | additive + **index change**: drops `client_invoices_organization_id_number_key`, creates partial unique indexes (WATCON numbers per org; external numbers per org + financial year); new `invoice_ra_allocations`; `org_settings.internal_invoicing` (default false); `purchase_orders.purpose` (back-filled from the project link) |
| 9 | `20261201100000_invoice_source_external` | renames only: enum value `TALLY`→`EXTERNAL`, a constraint, an index; re-labels attachment category |
| 10 | `20261202090000_client_credit_note_records` | additive; `adjustment_notes.ra_bill_id`, `financial_year`, unique credit-note number per org + year |

No migration deletes data. Existing invoices are back-filled `source = WATCON` (legacy) and keep numbers, amounts, payments and allocations. `org_settings.internal_invoicing` is **false for every organisation** after migration, i.e. WATCON stops generating invoices on deploy (intended).

Behaviour changes users will notice on day one: finalized documents can only be amended / cancelled / reversed by the Super Admin (others use **Request change**); project purchases, reservations and site challans are limited to the confirmed Sales Order; "Client Invoices" is replaced by **Accounts → Invoice Records**.

## 2. `npm run db:seed` — reviewed, safe

`prisma/seed.ts` only calls `syncRbac`: it upserts the **role names/descriptions** and **permission names/descriptions**, grants default permissions only to roles that have **no grants yet**, plus defaults for permissions that are new to the database, and revokes super-admin-only permissions from other roles. It creates **no users**, changes **no passwords**, touches **no company data**, and does not remove permissions you have customised. One side effect: role display names/descriptions return to the code defaults. Run it **after** the migrations (it refreshes the descriptions of the invoice permissions).

## 3. `scripts/report-legacy-invoices.ts` — reviewed, read-only

It only runs `SELECT`s (via `legacyInvoiceReport`) and prints: legacy invoices with no verified external reference, drafts, proformas with receipts, invoices verified with a difference, and ambiguous running bills (legacy invoice **and** an invoice record). It never writes. Run it before and after deployment and keep the output.

## 4. Before deploying — checklist

1. Freeze changes: ask users to stop entering data; note the time.
2. **Backup (mandatory)** — full logical dump, kept off the database host:
   `pg_dump --format=custom --no-owner --file=watcon_pre_v2_<date>.dump "<PRODUCTION_DIRECT_URL>"`
   (managed Postgres: also take a provider snapshot / point-in-time-recovery marker). Verify the file: `pg_restore --list watcon_pre_v2_<date>.dump | head`.
3. **Restore rehearsal**: restore that dump into a scratch database (`createdb` + `pg_restore`) and run steps 5–6 there first. Do not skip.
4. Read-only status check against production: `DATABASE_URL=<prod> DIRECT_URL=<prod> npx prisma migrate status` — confirms exactly which of the 10 migrations are pending and that none is failed/modified.
5. Capture "before" numbers for reconciliation: counts and totals of `client_invoices`, `payments`, `supplier_bills`, `purchase_orders`, `stock_balances` (e.g. `select count(*), sum(total) from client_invoices;`).
6. Run `report-legacy-invoices.ts` against production (read-only) and save the output.

## 5. Migrate

```
DATABASE_URL=<prod session/direct url> DIRECT_URL=<same> npx prisma migrate deploy
DATABASE_URL=<prod> npm run db:seed
```
`migrate deploy` applies only pending migrations, in order, each in its own transaction; stop on the first error and do **not** retry blindly — go to Rollback. Immediately verify: `npx prisma migrate status` shows "up to date"; `select internal_invoicing from org_settings;` is `false`; before/after counts from step 4.5 match (invoice count and totals unchanged).

## 6. Deploy the application

Build from the reviewed commit (`npm run build` — runs `prisma generate`), deploy through the normal channel, then restart. Keep the previous release artefact available for rollback. Set nothing new in the environment (no new variables were introduced).

## 7. Legacy invoice reconciliation (after deployment, by Accounts)

1. Open **Accounts → Invoice Records** — the banner lists how many legacy invoices have no verified reference.
2. For each legacy invoice: open it, compare with the original invoice in your accounting software, then **Link invoice**: enter the invoice number, date, total and upload the original. A different total needs a note; nothing on the legacy record, its payments or allocations changes.
3. Never record a legacy invoice again as a new invoice record (the app refuses it).
4. Items the report lists as *ambiguous* must be resolved by a person (usually: decide which record is the real one, then ask the Super Admin to cancel the other).
5. New invoices from now on: make them in your accounting software, then **Record invoice** (document upload is mandatory).

## 8. Post-deployment verification

Sign in as Super Admin, an Admin and an ordinary employee and confirm: (a) Admin sees **Request change** (not Amend/Cancel) on a finalized PO; (b) a draft SO → confirm → material planning shows requirements; (c) a PO for an item not on the SO is refused; (d) receipt without proof cannot be confirmed; (e) a site challan above the SO quantity is refused; (f) running bill shows the advance / outstanding panel; (g) **Record invoice** needs the document and refuses a duplicate number; (h) client payment against it updates Project Accounts; (i) a credit note can be recorded and a second one for the same shortage is refused; (j) `scripts/audit-stock-postings.ts` (read-only) reports 0 errors and 0 account mismatches; (k) old documents (POs, bills, receipts, invoices) still open.

## 9. Rollback

* **Before migrating**: nothing to roll back — keep the old release.
* **Migration failed part-way**: Prisma stops at the failing migration; the failed one is rolled back by its own transaction. Do **not** edit `_prisma_migrations` by hand. Restore the pre-deployment dump into a fresh database (or over the old one with the application stopped): `pg_restore --clean --if-exists --no-owner -d "<prod>" watcon_pre_v2_<date>.dump`, then redeploy the previous release.
* **Problem found after go-live**: stop the app, **restore the backup** (data entered since the backup is lost — export it first if it matters), redeploy the previous release. The new schema is not reversible by down-migrations (none exist); the previous release must not be run against the migrated schema because it expects the old invoice-number index and enum values.
* Decide the rollback point **before** starting: after users enter new data on the new release, a restore discards it.

## 10. What is NOT done by this runbook

No commit, push, deploy, production migration or Firebase migration has been performed by the assistant. All of the above is for the owner to execute.
