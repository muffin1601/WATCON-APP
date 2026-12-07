# Data Mapping — PostgreSQL (Prisma) → Firestore

_Design from Batch 1; Batch 2 implemented the identity, settings and master collections (see "Implemented in Batch 2" below). Collection names live in `src/lib/firebase/paths.ts` (`COL`, `SUB`, `TOP`). Indexes are added to `firebase/firestore.indexes.json` in the batch that adds the query._

## Conventions

| Topic | Rule |
|---|---|
| Path | `orgs/{orgId}/{collection}/{docId}` — tenant in the path |
| Ids | `randomUUID()` (Batch 2 decision: the existing zod schemas validate ids as UUIDs, so URLs, forms and actions stay unchanged); **deterministic ids** where uniqueness or idempotency matters (below). Ids are never user input (`seg()` rejects unsafe values). Auth uid == user id. |
| Money / qty / rate / pct | Scaled **integers** (`numbers.ts`): money ×100 (paise), qty ×1000, rate ×10⁴, pct ×100. Never doubles. Decimal strings at every app boundary, as today. |
| Timestamps | Firestore `Timestamp` (server time via `FieldValue.serverTimestamp()`) |
| Business dates | `"YYYY-MM-DD"` strings (invoice date, due date, joining date) — sortable, no time-zone shift. FY as `"2026-27"`. |
| Enums | Same string values as the Prisma enums |
| Optional fields | Written as `null`, never omitted / `undefined` |
| Delete | Never hard-delete business records: `archived` / `cancelled` / `deleted` + who, when, reason (existing rule) |
| Lines | **Embedded** as `lines: [{ lineId, … }]` in the header document (one read per document, atomic edit). Stable `lineId` for references. Header doc limit 1 MiB ≈ thousands of lines — far above real POs / SOs. |
| Unique values | Guard docs `uniques/{uniqueKey(kind, …parts)}` created in the same transaction (case-insensitive, hex-encoded) |
| Idempotency | `idempotency/{kind_key}` created in the transaction; repeat returns the first result |
| Audit | `auditLog` entry written **in the same transaction** as the change |

## Collections (all under `orgs/{orgId}/`)

| Firestore collection | Doc id | From Prisma model(s) | Notes |
|---|---|---|---|
| _(org doc itself)_ `orgs/{orgId}` | auto | Organization | name, codes |
| `settings` | `org` | OrgSettings, DocumentSeries, ApprovalLimit, PaymentTermTemplate defaults | one small doc, cached per request |
| `roles` | role key (`ADMIN`…) | Role, RolePermission, Permission | `permissions: string[]` per role; catalogue stays in code (`permissions/definitions.ts`) |
| `users` | **Firebase Auth uid** | User, DepartmentMember (ids array) | Auth holds password; doc holds profile, role, status, `projectIds` |
| — | — | Session, PasswordResetToken, RateLimitEvent | Replaced by Firebase session cookies, Firebase reset links; rate limit → `rateLimits/{key}` (Batch 2) |
| `counters` | `{docType}__{FY}` | DocumentCounter, CodeCounter | incremented inside the creating transaction |
| `uniques` | `uniqueKey(...)` | all `@@unique` constraints on business values | username, email, employee code, invoice no + FY, credit-note no + FY, … |
| `departments` | auto | Department | |
| `projects` | auto | Project, ProjectMember (`memberIds[]`), ProjectStatusUpdate (subcollection `statusUpdates`) | |
| `tasks` | auto | Task, TaskDepartment, TaskAssignee (`assigneeIds[]`) ; TaskComment, TaskActivity → subcollections | |
| `parties` | auto | Party | clients + suppliers |
| `items`, `brands`, `itemBrands` | auto | Item (+ItemImage → attachments), Brand, ItemBrand | `itemBrands` keeps `reorderLevel`, `targetStock`, `lastPurchaseRate` (scaled ints) |
| `locations` | auto | StockLocation | warehouse / site / in-transit / quarantine |
| `stockBalances` | `{itemBrandId}__{locationId}` | StockBalance (+ reserved total) | the only mutable stock numbers; updated in posting transactions |
| `stockMovements` | deterministic from source (e.g. `grn_{grnId}_{lineId}`) | StockTransaction | immutable ledger; `create()` makes double posting impossible |
| `stockReservations` | auto | StockReservation | also bumps `reserved` on the balance doc in the same transaction |
| `stockCounts` | auto | StockCount (+ lines embedded) | |
| `requirements` | auto | MaterialRequirement | `allocatedQty` counter guards "no double ordering" |
| `purchaseRequisitions` | auto | PurchaseRequisition + PrLine | |
| `rfqs` | auto | Rfq + RfqLine + RfqSupplier | |
| `supplierQuotations` | auto | SupplierQuotation + QuotationLine | |
| `purchaseOrders` | auto | PurchaseOrder + PoLine (received / billed counters per line), PoRevision → subcollection `revisions` | |
| `grns` | auto | Grn + GrnLine | proof files in `attachments` (`entityType: "grn"`) |
| `challans` | auto | Challan + ChallanLine | |
| `supplierBills` | auto | SupplierBill + SupplierBillLine | |
| `clientQuotations` | auto | ClientQuotation + lines; revisions → subcollection | |
| `clientPos` | auto | ClientPo + lines + milestones; revisions → subcollection | |
| `salesOrders` | auto | SalesOrder + SoLine (delivered / billed counters) + PaymentMilestone; SoAmendmentRequest → subcollection `amendments` | |
| `raBills` | auto | RaBill + RaBillLine | |
| `invoiceRecords` | auto | ClientInvoice + InvoiceLine; InvoiceRaAllocation → embedded `raAllocations[]` (reversed, never removed) | |
| `payments` | auto | Payment | |
| `paymentAllocations` | auto | PaymentAllocation | separate docs: queried per invoice, per payment, per SO |
| `adjustmentNotes` | auto | AdjustmentNote | credit / debit notes |
| `attachments` | auto | Attachment (+ AttachmentBlob → **Cloud Storage**) | ✅ implemented in Batch 1 |
| `notifications` | auto | Notification | `userId`, `read`, `createdAt` |
| `auditLog` | auto | AuditLog | append-only |
| `summaries` | `project__{id}`, `salesOrder__{id}`, `purchaseOrder__{id}`, `dashboard__{orgId}` | _(new read models)_ | pre-computed figures for fast screens |
| `idempotency` | `{kind}_{key}` | idempotency_key columns | |

## Transaction boundaries

One Firestore transaction = one business action, same as one `db.$transaction` today. Firestore server transactions lock the documents they read; all reads come before writes.

| Action | Reads (locked) | Writes (atomic) |
|---|---|---|
| Upload attachment ✅ | idempotency doc | attachment doc, audit, idempotency (bytes uploaded just before; removed on failure) |
| Create numbered document | counter, uniques, requirement(s) | document, counter +1, unique guard, requirement `allocatedQty`, audit, idempotency |
| Post receipt (GRN) | GRN, PO, balances, idempotency | movements (`create`), balances, PO line counters, GRN status, attachments `locked`, summaries, audit |
| Issue / receive challan | challan, balances, reservations, SO | movements, balances, challan, SO line counters, summaries, audit |
| Reserve stock | balance, requirement / SO | reservation, balance `reserved`, audit |
| Record payment / allocation | payment, invoices / bills, idempotency | payment, allocations, invoice / bill paid totals, summaries, audit |
| Cancel / reverse (Super Admin) | target + dependants | reversal movements / allocation reversals, status, summaries, audit |

Limits to respect: ≤ 500 documents written per transaction (keep posting batches small), ≤ 10 MiB request, ~1 sustained write/second per single document (counters and summaries are per-org / per-document, well within that for WATCON's volume).

## Planned composite indexes (added per batch)

`attachments (entityType, entityId, deleted, createdAt↓)` ✅ · `purchaseOrders (status, createdAt↓)` · `purchaseOrders (projectId, createdAt↓)` · `purchaseOrders (supplierId, createdAt↓)` · `grns (poId, createdAt↓)` · `stockMovements (itemBrandId, at↓)` · `stockMovements (locationId, at↓)` · `salesOrders (projectId, status)` · `raBills (soId, raNumber)` · `paymentAllocations (invoiceId, reversed)` · `payments (projectId, date↓)` · `notifications (userId, read, createdAt↓)` · `tasks (assigneeIds ∋, status, dueDate)` · `auditLog (entityType, entityId, at↓)`.

## Not mapped 1:1

- **Joins** → denormalise display names on write (e.g. `supplierName` on a PO) or read the few referenced docs with one `getAll()`.
- **SQL aggregates / reports** → `summaries` read models + `count()` / `sum()` aggregation queries.
- **Full-text search (`ILIKE`)** → normalised lower-case `searchTokens[]` prefix arrays per document (Batch 9).
- **CHECK constraints / row locks / advisory locks** → validation inside the transaction (reads lock the docs).

## Implemented in Batch 2 (2026-12-04)

Code: `src/lib/firebase/store.ts` (helpers), `masters.ts` (typed views + access rules), `init.ts` (initialization); each module's `service.fs.ts` (or `settings.fs.ts`, `inventory/masters.fs.ts`) next to the unchanged `service.pg.ts`; `service.ts` dispatches by `DATA_BACKEND`.

### Top-level (no org yet at sign-in)

| Path | Fields | Purpose |
|---|---|---|
| `system/bootstrap` | `orgId`, `superAdminUid`, timestamps | one installation → one org; the Super Admin guard |
| `logins/{uniqueKey("username"\|"email", value)}` | `uid`, `orgId`, `kind` | sign-in identifier → account; global username / email uniqueness |
| `rateLimits/{sha256(key)}` | `hits: Timestamp[]` (≤ 200, 24 h) | sliding-window limits (login, reset, change password); raw key never stored |

### Under `orgs/{orgId}`

| Collection | Doc id | Key fields (prisma → firestore) |
|---|---|---|
| _(org doc)_ | org id | `name`, `legalName`, `address`, `phone`, `email`, `logoDataUrl` |
| `users` | Auth uid (UUID) | profile fields as Prisma `User`; `roleKey` (not `roleId`); `departmentIds[]` + `departmentJoinedAt{deptId: ts}` replace `DepartmentMember`; `joiningDate` "YYYY-MM-DD"; `fullNameLower`. No password hash (Firebase Auth holds it). |
| `roles` | `ROLE_KEY` | `permissions[]`, `name`, `description` (replaces Role / Permission / RolePermission) |
| `sessions` | 64-hex random sid | `userId`, `cookieHash` (SHA-256 of the Firebase cookie), `expiresAt` (idle), `absoluteExpiresAt`, `lastSeenAt`, `lastRevocationCheckAt`, ip, user agent |
| `settings/org` | `org` | OrgSettings fields; tolerances as pct ×100; letterhead fields; `series.{DOC}` = {prefix, width, includeFiscalYear}; `approvalLimits.{ROLE}__{DOC}` = paise |
| `counters` | `CODE_{SCOPE}__ALL`, `{DOC}__{FY}` | `value` (business codes PRJ/TSK/EMP… and document numbers) |
| `uniques` | `uniqueKey(kind, value)` | `ownerId` — kinds: `department_name`, `party_name`, `party_gstin`, `item_code`, `brand_name`, `item_brand` (itemId:brandId), `location_code`, `location_project` |
| `meta/versions` | — | `{collection: n}` bumped in every write to a cached master collection |
| `meta/rbac` | — | `knownPermissions[]` (so re-runs grant only NEW permissions to customised roles) |
| `departments` | UUID | Department fields, `nameLower` |
| `projects` | UUID | Project fields (dates as strings), `memberIds[]` + `memberAddedAt{}` (ProjectMember), **`taskAssigneeCounts{uid: n}`** (project visibility via tasks), `nameLower` |
| `projects/{id}/statusUpdates` | UUID | `body`, `authorId`, `createdAt` (append-only) |
| `tasks` | UUID | Task fields; `departmentIds[]`, `assigneeIds[]`, `assignees[{userId, assignedById, assignedAt}]`, **`viewerIds[]`** (assignees ∪ owner ∪ creator), `departmentSortKey`, `assigneeSortKey`, `priorityRank`, `version` |
| `tasks/{id}/comments` | UUID | `authorId`, `body`, `createdAt` |
| `taskActivity` | UUID | `taskId`, `projectId`, `actorId`, `action`, `fromValue`, `toValue`, `createdAt` (org-level → one query per timeline) |
| `notifications` | UUID | `userId`, `type`, `title`, `body`, `link`, `readAt`, `createdAt` |
| `parties` | UUID | Party fields; `creditLimit` paise, `tdsRate` pct ×100, `nameLower` |
| `items` | UUID | Item fields; `category` (string, as on PostgreSQL), `gstRate` pct ×100, `images[]` |
| `brands` | UUID | Brand fields, `nameLower` |
| `itemBrands` | UUID | `itemId`, `brandId`, `currentQty` (qty ×1000, 0 until Batch 4), `reorderLevel`, `targetStock`, `lastPurchaseRate`, `preferredSupplierId` — many brands per item |
| `locations` | UUID | StockLocation fields; system locations WH-MAIN / TRANSIT / QC-HOLD created by init |
| `auditLog` | UUID | as Prisma AuditLog; written in the same transaction as the change |

### Query strategy (why some lists filter in memory)

| Data | How it is read | Cost per screen |
|---|---|---|
| Master collections (users, departments, projects, parties, items, brands, item-brands, locations) | whole collection, cached per server instance; **exact invalidation** — 1 read of `meta/versions` per request, full reload only after a write | 1 read when unchanged |
| Tasks | indexed: `projectId ==`, `assigneeIds ∋`, `departmentIds ∋` when the screen has that filter; otherwise `viewerIds ∋ me` ∪ `projectId in [managed projects]` (or the org for `tasks.view_all`); field mask drops `description` | visible tasks only |
| Task / project timelines, audit log | composite indexes, `limit` | ≤ 100 docs |
| Status-update history, audit log totals, unread notifications | `count()` aggregation | 1 read / 1,000 entries |

Search (`contains`, case-insensitive), multi-select filters, the 10 task sort orders and page numbers are applied in memory on these already-scoped sets — Firestore has no `ILIKE`, and a composite index per filter × sort combination is not practical. Re-evaluate when an org passes ~3,000 tasks or ~5,000 items: move task counts to `summaries/*` and add `searchTokens[]` (Batch 9).

### Indexes added in Batch 2

`auditLog (entityType, entityId, createdAt↓)` · `auditLog (entityType, createdAt↓)` · `taskActivity (taskId, createdAt↓)` · `taskActivity (projectId, createdAt↓)` · `notifications (userId, createdAt↓)` · `notifications (userId, readAt)`; field exemptions for long text / maps (task description, comments, status bodies, data-URL images, rate-limit arrays …).

## Implemented in Batch 3 (2026-12-04) — sales, planning, procurement, receiving, stores

Code: `modules/commercial/core.fs.ts` (shared helpers, Sales-Order authority, delivery refresh, project-material read model), `modules/inventory/engine.fs.ts` (stock engine), `modules/inventory/reservations.fs.ts`, `modules/planning/requirements.fs.ts`; each module's `*.fs.ts` next to its unchanged `*.pg.ts`, dispatched by the original file name.

### Document convention (all Batch 3 collections)

Field names = Prisma field names. Lines are embedded (`lines[]`, stable `id`). Money ×100, qty ×1000, rate ×10⁴, pct ×100 integers; `@db.Date` → `"YYYY-MM-DD"`; DateTime → Timestamp; optional → `null`. Every status change bumps `version` (optimistic concurrency, same as `transition()`); the transaction re-reads the document, so a stale version or status is a conflict.

### Stock

| Collection | Doc id | Fields | Notes |
|---|---|---|---|
| `stockBalances` | `{itemBrandId}__{locationId}` | `onHand`, `reserved`, `reservedBy{projectId: qty}`, `lastTxnDate`, `itemId`, `brandId`, `locationId`, `locationType`, `locationProjectId` | the only mutable stock numbers; reservations live here too so one locked doc decides "free" |
| `stockMovements` | `deterministicUuid("stock-movement", org, idempotencyKey)` | StockTransaction fields (+ `effectiveType`, `locationType`, `locationProjectId`); `txnDate` string | immutable ledger, `create()` only; reversal key `reversal:<id>` |
| `stockReservations` | UUID | StockReservation fields + `soId`, `itemId`, `locationType`, `auto`, `releasedById`, `releaseNote` | status ACTIVE / RELEASED / FULFILLED; issues consume FIFO |
| `projectMaterial` | `{projectId}__{itemBrandId}` | `site{TYPE: qty}` (net by effective movement type at the project's site), `offsiteClientDelivery`, `challan{draft,sent,received,damaged,writtenOff}`, `traced{soLineId: qty}`, `grnDamagedRejected` | read model, `FieldValue.increment` only; replaces the SQL aggregations of planning / SO authority / delivery |
| `counters/CODE_STOCK_TXN__ALL` | — | `value` | movement codes STX-000001 |

Derived figures (`core.fs.ts`): delivered = challan sent − written off − damaged + site RECEIPT + off-site client delivery − site TRANSFER_OUT − RETURN_TO_SUPPLIER; SO authority "used" = drafts + sent − written off + RECEIPT + client delivery − returns; in transit = sent − received − written off.

### Planning

| Collection | Doc id | Fields |
|---|---|---|
| `requirements` | project: `deterministicUuid("requirement", org, project, itemBrand)`; general stock: UUID guarded by `uniques/general_requirement_<ib>` while OPEN | MaterialRequirement fields + `salesOrder{id,number}` + `allocations{"po_<po>_<line>" \| "rfq_<rfq>_<line>": qty}` (Σ = allocated; read in every PO / RFQ transaction → no double ordering) |

### Transactions (Batch 3)

| Action | Reads (locked) | Writes (atomic) |
|---|---|---|
| Confirm Sales Order | SO, project's driving SOs, requirements, project material, warehouse balances | SO status, requirements (sync), automatic reservations + balances, SO delivered / status, project status, audit |
| Reserve / release | confirmed SOs of the project, project material, balances, reservation | reservation, balance `reserved` / `reservedBy`, audit |
| PO create / edit / finalize | requirements (allocations), open POs / RFQs for the shortage, counter | PO, requirement allocations, audit |
| Post receipt (GRN) | GRN, PO, attachment records (proof), balances, existing movements, counter | GRN status, PO line counters + status, movements, balances, project material, SO delivered, reservations (warehouse receipt for a project), attachment `locked`, audit |
| Dispatch challan | challan, SOs (authority), project material, balances, own reservations | challan status, movements (source OUT, transit IN), reservations consumed, project material counters, audit |

## Implemented in Batch 4 (2026-12-05) — billing & accounts

Conventions as Batch 3 (field names = Prisma names, lines embedded, scaled integers, `version`, audit in the transaction).

- Doc ids: UUID (`newId()`); deterministic where a uniqueness / idempotency guard is needed. Field names = Prisma field names. Lines embedded (`lines[]`, each with a stable `id`). Money ×100, qty ×1000, rate ×10⁴, pct ×100 as integers (`enc` / `dec` from `lib/firebase/numbers`); decimal strings at every service boundary; `@db.Date` → `"YYYY-MM-DD"`, DateTime → Timestamp; optional → `null`. Every status change `version +1`. Audit in the same transaction (`auditTx`). Reads before writes (`prepare…` → writer pattern).
- Module split: `X.ts` = dispatcher (`export * from "./X.pg"` for pure helpers + `dispatch("billing"|"payables"|"insights", pg.fn, fs.fn)`), `X.pg.ts` = the unchanged PostgreSQL code (git-untracked rename of the old file; **do not edit its logic**), `X.fs.ts` = Firestore. The Firestore function must have the PG function's exact type (`typeof pg.fn`) so pages / actions are unchanged. Backend keys already flipped in `lib/backend.ts`: `billing`, `payables`, `insights` = postgres + firestore.
- No stored "summaries" collection: SO / project / PO financial summaries are **calculated on read** from the documents below (bounded counts per SO / project / PO; every rupee counted once). Pre-computed totals kept on documents: `payments.allocatedAmount / refundedAmount`, `supplierBills.paidAmount / adjustedAmount`, PO line `billedQty` (all updated in the posting transaction).

## Implemented in Batch 5 (2026-12-05) — storage, jobs, performance

| Collection / field | Content |
|---|---|
| `uploadSessions` | `id`, `userId`, `entityType`, `entityId`, `category`, `fileName`, `declaredType`, `sizeBytes`, `storagePath`, `status` (OPEN / COMPLETED / REJECTED / EXPIRED), `attachmentId`, `expiresAt`, `createdAt`. Swept daily by `attachmentMaintenance` (collection-group index on `status, expiresAt`). |
| `jobRuns` | `{job}__{period}` (e.g. `dailyReminders__2026-12-05`): lease (`leaseUntil`, `owner`), `status` (RUNNING / DONE), `result`. Makes every scheduled job idempotent. |
| `summaries/reconciliation` | Latest nightly stock + financial reconciliation result (counts and the first findings); Super Admins notified once a day. |
| `attachments.superseded` | `false` for the live version, `true` once replaced; lets Documents queries filter without scanning version chains. Older records without the field must be backfilled at import (Batch 8). |
| `attachments.category = PRODUCT_IMAGE` | Item images (entityType `item`). |
| `settings/org` `logoRef`, `signatureRef`, `stampRef` | Content-addressed object paths replacing inline base64 images. |
| `meta/versions.tasks` | Bumped inside every task write transaction; invalidates the per-instance task cache exactly. |
| Notifications from jobs | Deterministic ids (job + user + day) so a retry cannot duplicate them. |

New composite indexes (`firebase/firestore.indexes.json`, not deployed): `attachments (projectId, deleted, superseded, entityType, createdAt desc)`, `attachments (projectId, deleted, superseded, category, entityType, createdAt desc)`, `tasks (status, dueDate)`, collection-group `uploadSessions (status, expiresAt)` + field overrides for TTL-style sweeps.

## Collections (all under `orgs/{org}/`)
| Collection | Id | Content |
|---|---|---|
| `raBills` | UUID | RaBill scalars + `lines[]` (`id, soLineId, clientPoLineId, deliveredQty, contractQty, prevCertifiedQty, rate, gstRate, claimedQty, claimedAmount, certifiedQty, certifiedAmount, measurementRef, remarks`). `raNumber` per SO: allocated from a counter on the SO doc (`salesOrders/{so}.raSeq`, read + written in the same tx ⇒ serialised) and guarded by `uniques(ra_so, soId, raNumber)`. Doc number `RAB/…` via `allocateDocNumber(…,"RAB",…)`. |
| `payments` | UUID | Payment scalars (`direction IN/OUT`, `refundOfId`, `soId`, `poId`, `status POSTED/CANCELLED`, `allocatedAmount`, `refundedAmount`, `tdsAmount`, `paymentDate` string). Idempotency doc `idempotency/payment_<key>`; number via `allocateDocNumber`. |
| `paymentAllocations` | UUID | `paymentId`, `supplierBillId`\|null, `clientInvoiceId`\|null (history only — client money settles running bills), `amount`, `allocatedAt`, `reversedAt/By/Reason`; denormalised `partyId`, `projectId`, `poId`, `direction`. Never deleted — reversed. |
| `supplierBills` | UUID | SupplierBill scalars + `lines[]`; `paidAmount`, `adjustedAmount`; guard `uniques(supplier_invoice, partyId, invoiceKey)` while the bill is live. |
| `adjustmentNotes` | UUID | AdjustmentNote scalars (supplier notes and client credit-note records; client records carry `source:"EXTERNAL"`, `invoiceRecordId`, `raBillId`, `financialYear`, `partyNoteRef`). Guard `uniques(client_credit_note, FY, number)`. |
| `invoiceRecords` | UUID | External (Tally) invoice record: `number`, `financialYear`, `soId`, `projectId`, `partyId`, `invoiceDate`, `dueDate`, `kind` (`MATERIAL`/`ADVANCE`/`OTHER`), `milestoneId`, `taxable`, `cgst`, `sgst`, `igst`, `otherAdjustments`, `total`, `discrepancyAmount`, `reconciliationNote/By/At`, `status` (`ISSUED`/`CANCELLED`), `recordedById/At`, cancel fields, `idempotencyKey`, `raAllocations[{id, raBillId, amount, createdById, createdAt, reversedAt}]`. PDF in `attachments` (`entityType:"invoice_record"`, mandatory, stored in the same transaction). Guard `uniques(tally_invoice, FY, NUMBER)` released on cancel. |

## Cross-package interfaces
- **Client money settlement** — `src/modules/sales/ra-settlement.fs.ts` (already written, WP-A owns it afterwards): `readSettlementDocs`, `computeRaSettlement`, `raSettlementFs(orgId, projectId)`, `prepareRaPaymentRefresh(tx, orgId, projectId, actorId, patch?)` → writer. Anything that changes a client receipt (create / cancel / refund) or a certified bill must call it in its transaction, passing the documents it writes as `patch`.
- **SO billing position** (WP-A): `soBillingPositionFs(tx|null, orgId, soId, opts)` reads SO lines (`deliveredQty` is already maintained per line by Batch 3's delivery refresh, traced challan lines first then oldest order) and live running bills; same `SoLinePosition[]` result. `clientAccountFs`, `soAdvancePositionFs` (below) also WP-A.
- **Advance display** (WP-A): advance = money, never invoices. `advanceReceived` = Σ posted client receipts of the order (+ unallocated project-level are NOT the order's), `appliedToBills` = from settlement, `remainingAdvance` = free pool. A Tally ADVANCE invoice record that has no receipt behind it is shown as **"advance invoiced — payment not received"** and is never counted as received. Invoice records never change bill status or settlement.
- **PO financial summary** (WP-B): `poFinancialFs`-style calculation fed to `poFinancial` (po.pg.ts) from the PO doc + its live supplier bills + OUT payments of that PO (advance = payments with `poId` and no allocation). Wire into `procurement/po.fs.ts` (`getPo`, list) where it currently shows empty billing figures; update `billedQty` on PO lines from supplier bills.
- **Insights** (WP-C): reads the collections above only; never writes them.

## Ownership during the batch
- **WP-A** client billing: `sales/shared.ts` (cpoLineBilled / lock), `so-running-bill.ts`, `ra-bill.ts`, `ra-settlement.ts` (+ keep the `.fs`), `client-account.ts`, `quick-bill.ts`, `sales/pdf.ts` (RA-bill PDF), SO financial summary (`milestone-billing.fs.ts` received figures, SO page panels), client-PO billed quantities (`client-po.fs.ts` TODO), running-bill pages / project tabs / ungating UI, `tests/firebase/billing.test.ts`.
- **WP-B** payables: `payables/payments.ts` (ALL directions, client + supplier, allocations, refunds, reversals, cancel), `bills.ts`, `notes.ts` (supplier notes), `settlement.ts`, `payables/pdf.ts`, `actions.ts` check, PO financial summary + PO / GRN `billedQty`, supplier outstanding, `tests/firebase/payables.test.ts`.
- **WP-C** Tally records + accounts: rebuild `sales/invoice-record.ts` + `credit-note-record.ts` (+ actions, pages `/invoice-records*`, forms `components/sales/invoice-record-*.tsx`, sidebar link, running-bill / invoice panels) Firestore-only from `git show HEAD:<path>` (do NOT restore the staged deletions into the PostgreSQL side), `insights/accounts.ts`, `finance.ts`, `project-accounts.ts`, `accounts-pdf.ts`, `reports.ts`, `action-required.ts`, accounts / projects pages, `tests/firebase/accounts.test.ts`, `tests/firebase/tally-records.test.ts`.


Added during the batch: `salesOrders.raSeq` (running-bill number counter), `salesOrders.invoiceSeq` (Tally record counter), `uniques` kinds `ra_so`, `tally_invoice`, `client_credit_note`, `supplier_invoice`; idempotency doc `payment_<key>`. Client-money settlement is calculated by `sales/ra-settlement.fs.ts`; project workspace views by `insights/workspace.fs.ts`.

## Batch 6 (audit) — no schema change

- **Search** (`modules/search/service.fs.ts`) reads the existing cached masters (`projects`, `users`, `departments`) and the actor-visible task list; no new collection, field or index. Result limits (5 / 6 / 5 / 4) and access rules match the PostgreSQL version.
- `help` is static JSON (`modules/help/content.json`), no database. `MODULES` now marks every module as Firestore-capable; the unit test `production-readiness gate` fails if one is added without a Firestore implementation.
- Quarantined (kept, excluded from type-check and the PostgreSQL integration run): `tests/integration/{quotations,running-bills-v2,sales,so-po-driven}.test.ts` — they test the removed internal client-invoice code. Their rules are covered on Firebase by `billing`, `tally-records`, `batch4-workflow`, `payables` tests; map: SO-line billed quantity ↔ `billing.test` "cumulative bills", advance / partial payment ↔ "client money settles bills oldest first", invoice duplicates ↔ `tally-records` "duplicate numbers", credit notes ↔ `tally-records` "credit notes".
