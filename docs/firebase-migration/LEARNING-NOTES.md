# Firebase — Learning Notes (for WATCON)

Short explanations, each tied to where WATCON uses it.

## Firestore: collections and documents

- A **document** is one JSON-like record (max 1 MiB) with an id — like a table row, but it can hold nested maps and arrays. Example: `orgs/abc/purchaseOrders/Xy12` holds the PO header **and** its lines array.
- A **collection** is a folder of documents (like a table, but with no fixed columns). Documents can have **subcollections** (`purchaseOrders/Xy12/revisions`).
- There are **no joins**. You either copy the few fields you need for display (e.g. `supplierName` on the PO) or fetch the referenced documents in one batch (`getAll`).
- You pay per document **read / write / delete**, not per query — so screens are designed to read few documents (embedded lines, pagination, summary documents).
- Numbers are 64-bit ints or doubles; WATCON stores money and quantities as **integers in the smallest unit** (₹12.50 → `1250` paise) so totals are exact.

## Indexes

- Every query must be served by an index. Single-field indexes are automatic.
- A query that filters/sorts on **several fields** (e.g. `entityType == X and entityId == Y order by createdAt desc`) needs a **composite index**, declared in `firebase/firestore.indexes.json`. The emulator accepts any query; production rejects queries without their index and prints a link to create it — so we declare them up front.
- Indexing costs write time and storage; fields never queried (hashes, long text) are excluded (`fieldOverrides`).

## Transactions

- `db.runTransaction(async tx => { reads…; writes… })` — all reads first, then writes; everything commits together or nothing does.
- Server-side (Admin SDK) transactions **lock** the documents they read, so two users posting the same receipt cannot both succeed. If contention happens, Firestore retries the function automatically — so the function must not have side effects outside `tx` (e.g. no emails inside it).
- `tx.create()` fails if the document already exists → WATCON uses fixed ids (e.g. one stock movement per receipt line) to make double posting impossible.
- `FieldValue.increment(n)` adds atomically — exact with integers.

## Authentication

- Firebase Auth stores users and passwords (hashed by Google) and issues **ID tokens** (JWT, 1 hour).
- WATCON flow (Batch 2, as built): the login Server Action checks the password with Firebase Auth's REST API, gets an ID token, and exchanges it for an **httpOnly session cookie** (`createSessionCookie`, max 14 days). Every request verifies the cookie on the server. The browser never holds a Firebase token.
- **Custom claims** are small facts the server stamps into a user's tokens. WATCON sets only `orgId` (`setCustomUserClaims`). The role is NOT a claim — it lives in Firestore so a role change applies on the next request.
- **Session cookie vs. session doc**: the Firebase cookie proves *who* you are; WATCON's `sessions/{sid}` doc says *this device is still signed in* (idle timeout, logout of one device). Firebase cookies created in the same second are byte-identical, so WATCON prefixes its own random `sid`.
- **Revocation**: `revokeRefreshTokens(uid)` invalidates all of a user's cookies, but only checks that ask (`checkRevoked: true`, one extra call) notice — WATCON asks every 5 minutes and deletes its session docs immediately.
- **Disable a user**: `updateUser(uid, { disabled: true })` — they cannot sign in or refresh anywhere.
- **Password reset**: `generatePasswordResetLink(email)` returns a link with a single-use `oobCode` (1 hour). WATCON keeps its own reset page and applies the code with the REST `accounts:resetPassword` call.
- **Public sign-up**: the web API key is public, so anyone can create an Auth account unless sign-up is disabled in the console. That is why WATCON requires the server-set `orgId` claim AND a WATCON profile before granting any session.
- **Blocking functions** (`beforeUserCreated`) run before Firebase creates an account and can reject it; accounts created with the Admin SDK skip them. Needs Identity Platform.

## Admin SDK

- The server-side library (`firebase-admin`) authenticated with a **service account**. It **bypasses security rules** — it has full access — so it must only run on the server and the app's own checks are what protect data.
- WATCON: `src/lib/firebase/admin.ts` (`adminDb()`, `adminAuth()`, `adminBucket()`), marked `server-only`.

## Security rules

- Rules decide what **client SDKs** (browsers, mobile apps) may read/write. WATCON's rules deny everything, because all access goes through the server.
- Rules are tested in the emulator (`tests/firebase/security-rules.test.ts`).

## Cloud Storage

- Stores files (photos, PDFs) in a **bucket**, addressed by path. WATCON's bucket is private: files are uploaded by the server, their metadata (hash, size, who, which GRN) goes to Firestore, and users get the file through the server or a **signed URL** that expires in minutes.

## Cloud Functions (2nd gen)

- Server code that Google runs on triggers: HTTP, schedules (cron), Firestore / Storage events. 2nd gen runs on Cloud Run (better concurrency, longer timeouts).
- WATCON uses them only for **background** jobs (e.g. the daily orphan-file report in `functions/src/index.ts`), region `asia-south1`. Screens never wait on a function.

## Local Emulator Suite

- Local fake Firestore, Auth, Storage (and Functions) with a UI at http://127.0.0.1:4000. Project `demo-watcon` — a "demo-" project cannot touch real cloud resources.
- `npm run firebase:emulators` (explore) · `npm run test:firebase` (start emulators → run tests → stop). Needs Java 21.

## Patterns used in Batch 2

- **Reads before writes in a transaction.** Firestore rejects a read after the first write. WATCON's helpers are split accordingly: `claimUnique()` reads the guard and returns a function that writes it later; `allocateCode()` (read + write) must be the last read.
- **Uniqueness without UNIQUE indexes.** `uniques/{uniqueKey(kind, value)}` is created in the same transaction as the record; a second record with the same (case-insensitive) value finds the guard and gets a conflict. Renames release the old guard.
- **Counters** (`PRJ-0001`, `TSK-00001`): one counter document per sequence, incremented inside the creating transaction; if two users create at once, Firestore retries one transaction, so numbers never repeat.
- **Arrays for membership.** `assigneeIds`, `departmentIds`, `memberIds`, `viewerIds` are arrays so `array-contains` finds "tasks assigned to me" with one indexed query. A query may contain only one `array-contains`.
- **Denormalised counters for access.** `projects.taskAssigneeCounts` lets "projects where I have a task" be answered from the project document, updated with `FieldValue.increment` in the task's transaction.
- **`count()` aggregations** return a number without reading documents (billed ~1 read per 1,000 index entries) — used for unread notifications, audit-log totals, status-update history.
- **Field masks** (`query.select(...)`) send only the fields a list needs (task lists skip `description`) — same read cost, less data and latency.
- **Version-stamped cache.** Small master collections are cached in server memory; `meta/versions` is bumped in the same transaction as every write, and every request reads that one document first — fast and never stale.
- **Same contract, two backends.** `dispatch("tasks", pg.fn, fs.fn)` picks the implementation per call from `DATA_BACKEND`; TypeScript forces the Firestore function to have the PostgreSQL function's exact type, so pages cannot tell the difference.

## Running the emulator tests on Windows

Run from a path with an upper-case drive letter (`C:\Users\…`, e.g. a normal PowerShell window). If the working directory is `c:\…` (lower-case, as some editor terminals report it), Vitest loads itself twice and every test fails with "Vitest failed to find the current suite".

## Batch 3 — Firestore transactions and inventory consistency

Batch 3 moved everything that changes stock (receipts, challans, site receipts, reservations, manual adjustments) to Firestore. These are the ideas that keep stock correct when several employees work at the same time.

### How a Firestore transaction protects stock

- On the server (Admin SDK) a transaction **locks every document it reads** until it commits. If two employees issue the same cable from the same warehouse at the same moment, both transactions read the same balance document. Firestore lets one commit; the other is **retried automatically** and now sees the lower balance, so it fails with "Insufficient stock" instead of driving the stock negative.
- Consequence: anything a decision depends on **must be read inside the transaction**. Reading a balance before the transaction and writing it inside would lose the lock (a "lost update").
- The retry also means the transaction function can run several times: it must not send e-mails or upload files. Files are uploaded first (Batch 1 attachment service, idempotent), and only their records are checked / locked inside the transaction.
- **All reads first, then all writes.** Firestore rejects a read after the first write. WATCON's helpers are built in two phases: `await stock.prepare()` / `const commit = await prepareDeliveryRefresh(…)` do the reads and checks; the caller then writes and calls `stock.commit()` / `commit()`. This is the same idea as `claimUnique()` in Batch 2.
- A transaction can write ≤ 500 documents. A receipt or challan writes about 2–3 documents per line plus a few headers, so documents are limited to 200 lines.

### One authoritative stock ledger

- `stockMovements` is the **ledger**: one immutable document per movement (receipt, transfer leg, consumption, adjustment, reversal). It is never edited; a mistake is corrected by a **reversal** entry.
- `stockBalances/{itemBrand}__{location}` is the **balance**: on-hand quantity, reserved quantity and reservations per project. The engine (`modules/inventory/engine.fs.ts`, class `StockPosting`) is the only code that writes either, and it always writes **both in the same transaction** — so "balance = sum of ledger" always holds. `itemBrands.currentQty` (company total) is updated in the same transaction with `FieldValue.increment`.
- The reconciliation report (integrity check) re-adds the ledger and compares it with every balance, the company totals and the open reservations; any difference is reported, never "fixed" silently.

### Idempotency: the same action can never post twice

- Every movement has an **idempotency key** (`grn:<receiptId>:<lineId>`, `challan:<id>:<lineId>:out`, a form's random key for manual entries). The movement's document id is a **deterministic UUID** computed from that key, and it is written with `create()`, which fails if the document already exists. A double-tap, a retried request or two employees posting the same receipt therefore produce **one** movement — the second attempt fails and its whole transaction (balance included) is rolled back.
- A reversal's key is always `reversal:<originalId>`, so a movement can be reversed only once.
- Documents created from a form (receipts, challans, site issues) store the form's client key in `idempotency/{kind}_{key}`; repeating the submit returns the first document.
- Document numbers (`GRN/2026-27/0001`) and movement codes (`STX-000001`) come from counter documents read in the creating transaction — two creators can never get the same number.

### Reservations without double promises

- A reservation reduces the **free** stock of one location: `free = onHand − reserved`. Because the reserved quantity (and a per-project breakdown, `reservedBy`) lives on the **same balance document** as the stock, every reservation and every issue reads and locks that one document. Two projects reserving the last 10 units at once: exactly one succeeds.
- An issue for project A may use A's own reservation and free stock, never stock reserved for project B. Issuing for A consumes A's reservations first (oldest first) in the same transaction.
- Reservations are tied to the **confirmed Sales Order**: you can reserve only items on the project's confirmed orders and never more than they still need. Confirming an order (or approving its amendment) reserves free warehouse stock for it automatically, so planning never asks to buy what the stores already hold.
- Using another project's reserved stock needs an authorised **release** first (audited), then a new reservation.

### Read models instead of SQL aggregations

- Firestore has no `SUM … GROUP BY`. Planning, the Sales-Order authority check and delivery tracking need "how much reached project X", so each change updates a small **read model** in the same transaction: `projectMaterial/{project}__{itemBrand}` (site receipts, transfers, consumption, challan quantities sent / received / written off, damage) using `FieldValue.increment` — exact on integers and no read needed.
- Purchase-order quantities already allocated to a requirement are kept on the requirement document (`allocations`), which every PO / RFQ transaction reads (and so locks) before adding to it — two people cannot order the same shortage twice.

### Testing concurrency

- The emulator behaves like production for transactions. `tests/firebase/stock-engine.test.ts` fires several issues of the same stock **in parallel** (`Promise.allSettled`) and checks that exactly the available quantity left and the ledger still sums to the balance.

## Batch 4 — money in Firestore

### Exact money
- Money is stored as **integer paise** (₹4,080.00 → `408000`). Firestore doubles cannot hold 0.1 exactly, and adding doubles drifts; integers add exactly. The service layer converts to decimal strings at the boundary, and all arithmetic (settlement, outstanding, GST) uses the `lib/money` helpers on those strings. A bug the end-to-end test caught: a function that spread the raw document leaked `408000` to the page — **never return a stored document without converting its money fields**.

### Atomic financial posting
- One business action = one transaction: the payment, its allocations, the bill's paid total, the running-bill status refresh and the audit entry commit together or not at all. All reads (bills, receipts, balances) come first, then the writes — the helpers return a "writer" for the second phase (`prepareRaPaymentRefresh`).
- **Idempotency**: the payment's document id is derived from the form's key and written with `create()`, so a double-click or retry cannot post twice. **Duplicate invoice numbers** use a guard document per (company, financial year, number, case-insensitive) written in the same transaction, deleted on cancel.
- **Counters per parent**: the next running-bill number for a Sales Order is a counter on the SO document, which every bill creation reads and writes — Firestore locks it, so two simultaneous bills get consecutive numbers.

### Calculated, not stored
- Which running bill a receipt pays is *calculated* (oldest bill first) from the bills and receipts, instead of storing allocation rows; only each bill's status is stored. So a new receipt, a cancelled receipt or a refund can never leave stale allocations. Summaries (SO account, project accounts, PO summary) are also calculated on read from a bounded set of documents; each rupee is counted once (received = paid into bills, advance = unused receipts).
- **Reference records**: Tally invoices and credit notes are recorded for the audit trail; they never change what has been paid.

### Queries without composite indexes
- Equality filters on several fields (and `in` on one) are served by Firestore's automatic single-field indexes; sorting is done in memory over the already-scoped set. Only a filter + `orderBy` on a different field needs a declared composite index.


## Batch 5 — Storage, Functions and paying for reads

- **Never upload through your own server if you can avoid it.** The server hands out a *signed URL* (a short-lived permission to write exactly one object), the browser sends the bytes straight to Storage, then calls the server to say "done". The server must then *check the stored object itself* (size, type, hash) — the browser's word is not proof. Metadata is written only after that check, in one transaction.
- **Signed URL ≠ public URL.** It expires in minutes, is tied to one object and one method, and is only issued after your own permission check. Never store it; mint a new one each time.
- **Write-once objects** (`ifGenerationMatch: 0`) mean a retried or malicious second upload cannot replace evidence.
- **Cloud Functions should be thin.** Let them own *when* (a schedule) and call the app for *what*. Two copies of a business rule will drift. Make every job idempotent (a "ran today" document with a lease) because schedulers retry and fire twice.
- **Firestore bills documents read, not screens.** A query returning 400 documents costs 400 reads even if you show 20. Fixes, in order of payoff: (1) don't load a collection to count it — use `count()` (1 read per 1,000 entries) or a stored counter; (2) cache small, slowly-changing collections per server instance with an *exact* invalidation signal (a version document bumped in the same transaction as every write); (3) paginate with `limit`/`offset` and filter in the query, not in memory; (4) avoid realtime listeners unless a screen truly needs live data.
- **Cache safety rule:** cache shared data, but apply the person's permissions *after* the cache, every time. Test that a cold instance equals a warm one.
- **Measure, don't guess.** `lib/firebase/metrics.ts` counts reads/writes exactly; emulator milliseconds are only comparable with each other. Budgets in `perf.test.ts` fail the build if a screen gets more expensive.
- **The emulator does not enforce composite indexes** — a query that works in tests can fail in production with "requires an index". Deploy indexes to a staging project and click through every list screen.
- **Windows/Vercel gotcha:** Server Actions default to a 1 MB body; raise `bodySizeLimit` (Vercel caps at 4.5 MB) or move big files to direct uploads.

## Auditing a Firebase app (Batch 6)

- **Security rules protect browsers, not your server.** The Admin SDK ignores rules entirely, so "the rules are deny-all" proves only that nobody can bypass the app. Whether an employee can read a project is decided by WATCON's own service checks — that is what the audit tests (outsider gets "not found"), not the rules file.
- **The emulator is not production.** It does not require composite indexes, does not sign real URLs, ignores bucket CORS and has no latency. Those three are the usual reasons a feature that passed every emulator test fails on day one; they are checked on a real **staging** project first.
- **Test the build you ship.** `next dev` hides problems `next build` finds: the production build failed on stale test type-checks that dev never ran. The browser test therefore runs `next start` on the production build.
- **Count pages, don't just check "200".** A PDF can render correctly and still carry a blank second page (a 4-pt spacer pushed past the bottom margin). The smoke test now prints every PDF's page count.
- **Browser dialogs:** the app warns about unsaved form changes (`beforeunload`); a script that navigates away from a dirty form hits that dialog — it is a feature, not a bug.
