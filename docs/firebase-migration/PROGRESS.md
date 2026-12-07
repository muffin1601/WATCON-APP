# Firebase Migration — Progress

_Last updated: 2026-12-05 (Batch 6 final audit). Plan: [PLAN.md](PLAN.md). Runbooks: [DEPLOYMENT.md](DEPLOYMENT.md) · [ROLLBACK.md](ROLLBACK.md)._

## Resume here

1. Read `AGENTS.md`, this file, `PLAN.md`, `DATA-MAPPING.md`, `SECURITY.md`, then `docs/workflow-v2/BUSINESS-RULES.md` (rules to preserve).
2. Local setup: create `.env.local` with `GOOGLE_APPLICATION_CREDENTIALS=C:\Users\Admin\Desktop\Sana\FirebaseSecrets\watcon-admin.json` (see Blockers).
3. Checks: `npm run firebase:check` (read-only, production) · `npm run test:firebase` (emulators) · `npm run firebase:smoke` (real app on emulators) · `npm run db:start` (local PostgreSQL for the regression suite) · `npx vitest run --project unit` · `npx tsc --noEmit`.
   **Windows:** run Vitest from an upper-case drive path (`C:\Users\…`, e.g. a normal PowerShell window). From `c:\…` (some editor terminals) every test fails with "Vitest failed to find the current suite".
4. Never: write to production Firebase from tests, deploy, commit, push, or migrate Supabase data.

## Status

| # | Batch | Status |
|---|---|---|
| 1 | Foundation | ✅ 2026-12-04 |
| 2 | Auth, administration & masters | ✅ 2026-12-04 |
| 3 | Sales, planning, procurement, receiving & stores (owner brief; PLAN batches 3–7 minus billing) | ✅ 2026-12-04 |
| 4 | Billing & accounts (running bills, Tally invoice / credit-note records, payments, advances, summaries) | ✅ 2026-12-05 |
| 5 | Storage, Cloud Functions, performance (owner brief) | ✅ 2026-12-05 |
| 6 | Final production-readiness audit | ✅ 2026-12-05 — verdict **NO-GO for production today / GO for staging** (see below) |
| 7+ | Staging run on real Firebase, pilot, cleanup of PostgreSQL code | — |

## Baseline before Batch 1 (2026-12-04, working tree with the owner's uncommitted changes preserved)

- `tsc --noEmit`: **14 errors**, all in 4 test files (`quotations`, `running-bills-v2`, `sales`, `so-po-driven` integration tests import the removed `modules/sales/invoice` / invoice APIs). `src/` clean.
- Unit: **99/99** (12 files).
- Integration (local embedded Postgres, `watcon_test`): **169/174** tests; 9 of 26 files fail — 4 cannot import the removed invoice modules, 5 tests assert pre–Batch-5 rules (manual project requirements, invoice-based client payments, KPI / pipeline expectations).
- `next build`: compiles, then fails its type-check on the same 14 test-file errors (pre-existing).

## Batch 1 — Foundation (done 2026-12-04)

**Verified**
- SDKs present: `firebase` 13.4.0, `firebase-admin` 14.5.1 (root); Functions: `firebase-functions` 7.4.0, `firebase-admin` 14.5.1. Firebase CLI 15.38.1.
- Config consistent (`.env`): project `watcon-app-8779f`, bucket, region `asia-south1`, all six `NEXT_PUBLIC_FIREBASE_*`. Credential file valid service account for this project.
- **Read-only production check (`npm run firebase:check`) — 7/7 PASS:** project id, region, web ↔ server config match, Firestore read (0 collections — empty), Storage bucket metadata (location `ASIA-SOUTH1`), Auth admin (no users yet), web API key belongs to this project. Nothing written.

**Built**
- `src/lib/firebase/config.ts` — public / server config parsing + safety guards (demo-only emulators, no partial emulator config, tests refuse production).
- `src/lib/firebase/admin.ts` — lazy Admin app / Firestore (REST transport in production) / Auth / bucket; credentials from env key pair or `GOOGLE_APPLICATION_CREDENTIALS`; `server-only`.
- `src/lib/firebase/client.ts` — browser Auth only, in-memory persistence, emulator aware; `client-only`.
- `src/lib/firebase/numbers.ts` — exact scaled-integer codec (money / qty / rate / pct) on top of `lib/money`.
- `src/lib/firebase/paths.ts` — collection catalogue, safe ids, deterministic ids, `uniqueKey`, attachment object paths.
- `src/lib/backend.ts` — `DATA_BACKEND` switch, module registry, `requireBackend`, `BackendNotMigratedError`. `src/lib/db/index.ts` now refuses PostgreSQL when `DATA_BACKEND≠postgres` (default unchanged → no behaviour change).
- `src/lib/firebase/attachments.ts` — private Storage attachment service: store (sniffed type, size limit, SHA-256, no overwrite, idempotent, metadata + audit in one transaction, cleanup on failure), get, list (indexed), read with integrity check, signed URL, archive (reason, bytes kept), lock in a caller's transaction.
- `firebase.json`, `.firebaserc` (default / prod = `watcon-app-8779f`, emulator = `demo-watcon`), `firebase/firestore.rules` + `firebase/storage.rules` (deny all), `firebase/firestore.indexes.json` (attachments index + field exemptions).
- `functions/` — Gen 2 TypeScript codebase `watcon`, Node 22, `asia-south1`; `attachmentOrphanReport` (daily, read-only). Builds clean. **Not deployed.**
- `scripts/firebase/emulators.mjs` (finds Java on PATH or a portable JRE under `.tools/`, forces `demo-watcon`, strips credentials) and `scripts/firebase/check-connectivity.ts`.
- npm scripts: `test:firebase`, `firebase:emulators`, `firebase:check`, `functions:build`. Vitest project `firebase`. `tsconfig` excludes `functions/`; ESLint ignores `functions/lib`. `.gitignore` covers emulator logs, `functions/node_modules|lib`, `.tools/`. `.env.example` documents the Firebase variables.
- Docs: PLAN, PROGRESS, DATA-MAPPING, SECURITY, LEARNING-NOTES.

**Tests (after Batch 1)**
- Unit **117/117** (14 files; +18: `firebase-foundation`, `firebase-bundle-guard`). The new `uniqueKey` test found and fixed a separator-collision bug.
- Emulator **11/11** (`npm run test:firebase`): attachment service (8) + deny-all rules from a real Web SDK client, signed out and signed in (3).
- `tsc`: 14 errors — identical to baseline, none new. ESLint on all new / changed files: clean.
- Integration re-run: **169/174**, the same 5 tests and 9 files failing as in the baseline. No regression.
- `next build`: compiles; type-check step still blocked by the 14 pre-existing test errors. No Admin SDK code in `.next/static`.

**Blockers / owner actions**
- `.env.local` does not exist and `GOOGLE_APPLICATION_CREDENTIALS` is not set anywhere. Create `.env.local` with:
  `GOOGLE_APPLICATION_CREDENTIALS=C:\Users\Admin\Desktop\Sana\FirebaseSecrets\watcon-admin.json`
  (the check above passed it for one command only). For Vercel later: `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`.
- Java was not installed. A portable Temurin JRE 21.0.13.1 (SHA-256 verified against Adoptium) was unpacked to `.tools/` (git-ignored, no system change). A system-wide JDK 21 is the permanent fix.
- 14 pre-existing test type errors block `next build` (stale tests for the removed internal-invoice code) — outside this migration's scope; fix or delete those tests.
- Bucket hardening and the other items in SECURITY.md §"Recommended before cutover".

**Next step — Batch 2 (Auth & administration):** Firestore-backed users / roles / settings, Firebase Auth sign-in with username → email lookup, server session cookies replacing `wc_session`, permission loading per request, rate limiting, password-reset email, Super Admin bootstrap script (emulator-tested; production run only with approval). Port `tests/integration/auth.test.ts` + `foundation.test.ts` to the emulator.

## Batch 2 — Auth, administration & masters (done 2026-12-04)

Scope (owner request): Firebase Authentication + projects, tasks, departments, team members / employees, clients, suppliers, items, brands, categories, warehouse / office locations, company settings, project assignments — plus dashboard, task reports / WhatsApp share and notifications, which those screens depend on.

**Architecture**
- Each module keeps its PostgreSQL code unchanged in `service.pg.ts`; the Firestore version is `service.fs.ts` (settings: `settings.fs.ts`; items / brands / locations: `inventory/masters.fs.ts`); `service.ts` dispatches with `dispatch(module, pg, fs)` (`src/lib/backend.ts`). TypeScript forces both to the same type, so pages, forms and actions are unchanged.
- `MODULES` marks auth, members, settings, projects, departments, tasks, parties, items, locations, dashboard, reports, notifications as migrated. `inventory` (stock engine) stays PostgreSQL and refuses on Firestore with `BackendNotMigratedError`.
- Ids are UUIDs (existing zod schemas validate UUIDs). Layout, fields, indexes, query strategy: [DATA-MAPPING.md](DATA-MAPPING.md). Auth design: [SECURITY.md](SECURITY.md).

**Built**
- Auth (`modules/auth/service.fs.ts`, `fs-identity.ts`, `lib/firebase/identity.ts`, `rate-limit.ts`): server-side password check (Firebase Auth REST), username or email sign-in, httpOnly cookie `wc_session` = random session id + Firebase session cookie, per-device session docs (idle + absolute expiry, logout of one device), Firebase revocation check every 5 min, disable / role change / resets revoke all sessions, change password re-issues the cookie, forgot-password and admin reset links via WATCON's own reset page, Firestore rate limits (same limits as PostgreSQL), self-registered Auth accounts refused.
- Members: Firebase Auth account + profile together (Auth account removed if the profile write fails); enable / disable sets Firebase `disabled`; case-insensitive unique email / username.
- Departments, projects (+ members, status history, activity, team tab), tasks (comments, history, notifications, optimistic version, project visibility counters), parties (unique name + GSTIN), items / brands / item-brands / categories (unique item code + brand name, many brands per item), locations (system locations, one site store per project), company / letterhead / commercial settings, numbering series, approval limits, roles & permissions, audit log, dashboard, task reports + WhatsApp text, notifications.
- Helpers: `lib/firebase/store.ts` (audit in transaction, counters, two-phase unique guards, version-stamped master cache), `masters.ts` (typed views + access rules with `permissions/scopes.ts` semantics).
- Initialization `npm run firebase:init` (`lib/firebase/init.ts`): org, 9 roles + permissions, settings defaults, code + document counters, system locations, first Super Admin from `BOOTSTRAP_ADMIN_*` (never printed, one-time, transaction-guarded). Refuses production without `--production` + `FIREBASE_INIT_CONFIRM`. **Not run against production.**
- Pages: in Firestore mode, sections that need not-yet-migrated modules are hidden (project commercial tabs / KPIs / documents tab, dashboard "My work", stock balances / ledger / reservations tabs, party documents panel); PostgreSQL mode unchanged. Shell (company name, unread count) and `/api/health` are backend-aware. `getRoleMatrix` and notifications take the org id (added parameter only).
- `functions/`: `blockSelfRegistration` (`beforeUserCreated`) — not deployed (needs Identity Platform). Indexes + field exemptions in `firebase/firestore.indexes.json`. `.env.example` notes. Smoke script `npm run firebase:smoke`.

**Tests (after Batch 2)**
- Emulator **36/36** (`npm run test:firebase`): Batch 1 (11) + auth (14) + modules (11).
- Real app on emulators (`npm run firebase:smoke`): sign-in through the login page, **36 screens return 200**, no error pages; cookie removed → `/login`.
- Unit **119/119** (+2). `tsc`: same 14 pre-existing test-file errors, none new. ESLint on new / changed files: 0 errors.
- PostgreSQL integration: **169/174**, same 5 tests / 9 files as the baseline — no regression.
- Bugs found by the tests and fixed: a unique guard wrote before later reads (Firestore read-before-write rule); same-second sign-ins produced identical Firebase cookies → random per-login session id.

**Known differences on Firebase (see SECURITY.md)**
- Reset codes valid 1 hour (PostgreSQL 30 min / 24 h). Disabled accounts get the generic sign-in error. Session maximum capped at 14 days.
- Item stock quantities / ledger empty, and opening stock on a brand link refused, until the stock engine (Batch 4). Location deactivation does not yet check remaining stock.
- Lists filter / sort in memory over indexed, scoped reads (DATA-MAPPING "Query strategy"); revisit at ~3,000 tasks or ~5,000 items.

**Owner actions**
- Firebase Console → Authentication: disable client sign-up, enable email enumeration protection, set the password policy (min 10, letter + number).
- When approved: `FIREBASE_INIT_CONFIRM=watcon-app-8779f npm run firebase:init -- --production` with `BOOTSTRAP_ADMIN_*`; deploy indexes; optionally Identity Platform + `blockSelfRegistration`.

## Batch 3 — Sales, planning, procurement, receiving & stores (done 2026-12-04)

Scope (owner brief): client quotations, optional client POs, Sales Orders + amendments, material planning, rate enquiries, purchase orders, reservations, brand-wise balances, stock ledger, material receipts, site challans, site receipts, returns / adjustments — plus attachments UI, activity history, change requests, project access and PDFs those screens need. Billing stays PostgreSQL (`MODULES.billing`).

**Architecture** (details: DATA-MAPPING "Implemented in Batch 3")
- Same split as Batch 2: `X.pg.ts` unchanged, `X.fs.ts` Firestore, `X.ts` dispatcher. `MODULES`: inventory, stores, planning, procurement, sales, commercial → firestore; new key `billing` (postgres only).
- One stock engine `inventory/engine.fs.ts` (`StockPosting`): reads first (balances locked, idempotent movement ids, own reservations, code counter), validates in memory, then writes ledger + balances + reservations + company totals + `projectMaterial` read model in the caller's transaction. Reservations live on the balance doc (`reserved`, `reservedBy`).
- Shared helpers `commercial/core.fs.ts`: project scopes, SO authority, delivery → SO lines / status, project lifecycle, receipt status. `planning/requirements.fs.ts`: SO → requirement sync; requirement `allocations` = the no-double-ordering guard.
- New (owner rule 6): confirming a Sales Order / approving its amendment **reserves free warehouse stock automatically**; receiving a combined/general PO line for a project into a warehouse reserves it for that project; SO cancel/close releases its reservations.

**Business rules verified (emulator)**
- Project material only per confirmed SO lines (unknown item / excess refused on PO, RFQ, challan, reservation).
- Purchase only the actual shortage: need − at site / in transit − reserved − incoming & on order − free warehouse stock; usable stock ⇒ 0 to buy; incoming POs reduce it; 4 concurrent POs for one shortage → 1 succeeds.
- Other projects' reservations visible (planning, breakdown — invisible projects masked) but unusable; concurrent reservations → 1 wins.
- Warehouse / office POs have no project; office refuses planning lines.
- Receipt needs stored, non-archived material photo + supplier challan/invoice (+ damage photo); site receipt needs signed challan; re-checked inside the posting transaction; proof locked after posting.
- No duplicate posting (deterministic movement ids; concurrent posts of the same / competing receipts → 1); over-receipt refused.
- Daily documents finalized in one step by employees; amend / cancel / close / reverse of finalized SO, PO, receipt = Super Admin; manual adjustments + write-offs = owner with reason + evidence.

**Tests**
- Emulator `npm run test:firebase`: **66/66** (10 files) — Batch 1–2 (36, one obsolete assertion updated: the ledger is now migrated) + stock engine 5, sales 6, procurement 7, stores 4, documents 5, end-to-end workflow 3 (SO → planning → RFQ / direct PO → receipt with proof → challan → site receipt for two competing projects, sufficient stock, warehouse / office purchasing, excess + concurrency rejection, permissions, reconciliation).
- Real app `npm run firebase:smoke`: **68 screens + 6 PDFs** (SO, PO, receipt, challan, quotation, client PO) on emulators, no errors.
- Unit **119/119** (backend-selection tests now use `billing` as the unmigrated example). `tsc`: the same 14 pre-existing test-file errors, none new. ESLint on all changed / new files: 0 errors.
- Bug found and fixed: balance writes used `merge`, which deep-merged `reservedBy` and kept a consumed project's entry (would have blocked other projects). Now whole-document writes; regression assertion added.
- PostgreSQL integration regression (local embedded Postgres `npm run db:start`): **169/174**, the same 5 tests / 9 files as the baseline (manual project requirements ×2, invoice-based client payments, KPI, pipeline expectations; 4 files import removed invoice modules) — no regression from the dispatch split.

**Batch 4 inputs verified** (workflow test asserts them): PO lines (qty, rate ×10⁴, taxable/total, accepted/received/billed qty, requirementId), receipts (poId, projectId, status, line poLineId, acceptedQty, unitCost, billedQty), stock movements (type, qty, unitCost, projectId, location), SO lines (qty, rate, deliveredQty, invoicedQty) and SO `milestones[]` (50/40/10 editable), reservations `soId`.

**Known differences / limits on Firebase**
- Delivered qty per SO line: traced challan lines first, then oldest order (billing nuances of `soBillingPosition` move with Batch 4).
- Purchase requisitions retired (prefill from PR → not found). Billing figures on SO / PO pages are empty until Batch 4; billing panels hidden.
- Ledger / lists filter in memory over one indexed query (revisit at ~20,000 movements per org).
- Transactions ≤ 500 writes ⇒ documents ≤ 200 lines (existing schema limits).

**Indexes:** 23 composite indexes + field overrides added to `firebase/firestore.indexes.json` (not deployed).

## Batch 4 — Billing & accounts (done 2026-12-05)

Scope (owner brief): running bills, external Tally invoice and credit-note records, client payments / advances / refunds / reversals, supplier bills and payments, SO / PO financial summaries, project accounts and financial reports. Decision recorded with the owner: the Tally invoice-record code is staged for deletion in the PostgreSQL working tree, so it was **rebuilt Firestore-only** (services, actions, pages, forms); the PostgreSQL side and the staged deletions were left untouched.

**Architecture** (layout: [DATA-MAPPING.md](DATA-MAPPING.md) "Implemented in Batch 4")
- Same split as before: `X.pg.ts` unchanged logic, `X.fs.ts` Firestore, `X.ts` dispatcher. `MODULES`: `billing`, `payables`, `insights` → firestore. `search` and `help` are now the only PostgreSQL-only modules.
- Client money settles **certified running bills oldest-first** (`sales/ra-settlement.fs.ts`, calculated, never stored per receipt); the rest is the client's advance. Applying an advance is therefore never new money. Tally invoice records are **reference only**: they never mark anything paid and never change settlement. An ADVANCE record with no receipt is shown as "advance invoiced — payment not received".
- Delivered quantity per SO line = `salesOrders.lines[].deliveredQty` (Batch 3 delivery refresh). Billing is on dispatched material, billed quantity from live bills; cumulative statement (previous value / outstanding, never re-charged).
- All posting is one transaction with exact scaled integers: payment + allocations + bill paid totals + running-bill status refresh + audit. Idempotent payments (deterministic id from the key + `create()`), per-SO bill numbers serialised by a counter on the SO doc, duplicate Tally numbers per company + FY and duplicate supplier invoice numbers by `uniques` guards.
- Summaries are **calculated on read** (no stored summaries collection): SO / project account (14 headline figures), PO financial summary, party ledger, reports. `accountsReconciliation` reports stored-vs-record mismatches and never fixes them.
- Project workspace on Firestore: billing / supplier-bill / payment / receipt / note tabs, order flow and command centre now read Firestore (`insights/workspace.fs.ts`; flow steps shared via `flowSteps`).

**Tests**
- Emulator `npm run test:firebase`: **91/91** (15 files) = Batch 1–3 (66) + billing 6 + payables 6 + Tally records 8 + accounts 4 + end-to-end reconciliation 1. The end-to-end test uses real stock (SO → challans → site receipt → two cumulative bills → partial / full settlement + advance → Tally record + duplicate refused) and asserts the stock integrity report and the financial reconciliation are clean and that `paymentReceived = received + advances`, `remaining = contract − paymentReceived`, `unbilled = contract − running bills`.
- Real app `npm run firebase:smoke`: **102 screens + 10 PDFs** (incl. running bill, supplier bill, payment receipt, project accounts) on emulators, no error pages, no PostgreSQL access in the server log.
- Unit **119/119**. `tsc`: only the 14 pre-existing test-file errors, none new. ESLint: 0 errors.
- Bugs found by the tests and fixed: `getRaBill` leaked the stored integers of the statement fields (would have shown 408000 for ₹4,080.00); the SO page and project Overview still queried PostgreSQL (now Firestore); project billing tabs were empty.
- **Not run:** the PostgreSQL integration suite (local embedded PostgreSQL does not start in this environment: ECONNREFUSED 5433). The PostgreSQL code changed only by file renames and small additive helpers (`client-account.pg` optional Tally fields and `soBillingLists`, `billVersion`, `paymentSourceOf`) — re-run `npm run db:start` + `npx vitest run --project integration` on your machine.

**Business rules verified (emulator)**
- Never bill unauthorised items / quantities (≤ SO line, ≤ delivered); earlier unpaid challan material stays visible and is never charged twice; concurrent bill generation → one draft, consecutive numbers.
- WATCON generates no invoice: employees record the Tally number, date, FY, exact amounts and a mandatory PDF; duplicates refused per FY (any case / spacing, also concurrently), released on cancel (Super Admin); credit-note records guarded (never above final-bill requirement or invoice balance).
- Partial / full / advance / several payments; refunds only from unallocated advance; cancel / reversals restore balances; supplier bills and payments stay linked to the PO, supplier advance before the bill allowed, over-payment refused; warehouse / office POs never affect a project's accounts; bills never move stock.
- Editable 50 / 40 / 10 milestones preserved (Tally ADVANCE / milestone records honour the schedule).

**Known differences / limits**
- "Received at site" value is approximate: project-material counters, traced challans first then oldest order.
- `projectAccountsDashboard` materials cost is recomputed from the ledger; not compared with the SQL result on identical data.
- SO close / cancel does not (yet) check existing running bills on Firestore — PostgreSQL does not either.
- `mrp-shortages` / `stock-by-location` reports are not covered by tests.
- No composite indexes were needed: every new query is equality (+ `in`) filters, sorted in memory. Queries to re-check on real Firestore: `payments (projectId, direction)`, `attachments (projectId, deleted)`.

**Owner actions:** run the PostgreSQL integration suite locally (see above); after Batch 4, the legacy `client_invoices` table data is not migrated (Batch 8 import).

## Batch 5 — Storage, Cloud Functions & performance (done 2026-12-05)

Scope (owner brief): finish Cloud Storage for every upload type, add Cloud Functions only where they are really needed, make the app fast and cheap on Firestore, measure it. Nothing deployed, committed or pushed; emulators only.

**Cloud Storage**
- **Direct-to-Storage uploads** (`lib/firebase/uploads.ts`, routes `api/attachments/uploads/**`): `start` (checks permission, size, declared type, creates an OPEN session) → browser PUTs the bytes (signed V4 URL in production; "proxy" PUT through the app on the emulator / without signing) → `complete`. `finalizeUpload` re-checks that the object exists, size, sniffed MIME and SHA-256, then writes metadata + audit + idempotency doc + session state in **one transaction**. A file only exists as an attachment after that — no metadata without a verified file, no orphan visible to users.
- Client (`lib/upload-client.ts`): real progress bars, 3 retries with back-off, restart on expired signature, re-send when the object never landed, cancel tells the server, PostgreSQL backend keeps the multipart route. Used by the attachments panel and the receiving-proof control (works with the phone camera).
- **Mandatory proof is verified, not trusted**: GRN submit / post and site-delivery challans call `assertProofStored` (object exists, size + hash match, stored at that record's path); a deleted or foreign object refuses the submit (`stores.test.ts`). `findBrokenAttachments` reports any record that fails this.
- Private access only: no public URLs. Downloads stream ≤ 4 MB after the access check; larger files get a **60-second signed redirect** issued after the same check. Thumbnails (`sharp`, WebP 360 px) are generated on demand, cached privately in the bucket and authorised like the file.
- Product images (new `PRODUCT_IMAGE` category, item page gallery) and **branding images**: logo / signature / stamp moved from base64 inside Firestore documents to content-addressed Storage objects (`logoRef` …); screens use `/api/branding/{kind}?v=hash`, PDFs read the bytes directly.
- `listProjectDocuments` now uses `count()` + offset / limit with query-level filters (`superseded == false`, category, entity types) instead of `limit(2000)` + in-memory filtering.

**Cloud Functions** (`functions/`, 2nd gen, Node 22, asia-south1; built, **not deployed**)
- Only schedule / transport: `attachmentMaintenance` 03:30 IST (expired upload sessions + orphan report), `authMaintenance` 03:45 (expired sessions / reset tokens), `dailyReminders` 08:30, `nightlyReconciliation` 02:15, `blockSelfRegistration` (auth trigger). Retries 2, small memory, `maxInstances` capped.
- Business rules stay in Next: Functions call `POST /api/internal/jobs/{job}` with `JOB_SECRET` (≥ 32 chars, constant-time compare). One implementation, no duplicated logic.
- **Idempotent**: `orgs/{org}/jobRuns/{job}__{period}` with a lease + DONE marker (a retry or double fire does nothing); notifications use deterministic ids (`create()` ignoring ALREADY_EXISTS).
- Reconciliation writes `summaries/reconciliation` and notifies Super Admins at most once per day.

**Performance** (measured with `lib/firebase/metrics.ts`, which counts exactly what Google bills; seeded org: 400 tasks, 500 files, 200 notifications, a confirmed SO with stock / reservations)

| Screen | Reads before | Reads after |
|---|---|---|
| Dashboard (warm instance) | 809 | **11** |
| Dashboard (cold instance, once per change) | 819 | 421 |
| Tasks list, page 1 | 404 | **5** |
| Project header (`getProject`) | 324 | **5** |
| Project Documents, page 1 | 33 (old code: up to 2000) | 33 |
| Session check / app shell | 3 / 2 | 3 / 2 |
| Command centre / accounts dashboard | 39 / 42 | 39 / 42 |
| Attachments panel (one record, 500 files) | 203 | 203 |
| Material planning / reservations | 13 / 7 | 13 / 7 |
| Client account / notifications bell | 15 / 16 | 15 / 16 |

- How: org task list cached per instance with **exact cross-instance invalidation** (`meta/versions.tasks`, bumped inside every task write transaction); permission filtering still applied per person after the cache; adaptive activity feed; new composite indexes; Server Actions body limit raised to 4.5 MB (the 1 MB default would have broken payment / Tally / stock evidence uploads); Vercel region `bom1`.
- Budgets are asserted in `tests/firebase/perf.test.ts` — a screen that starts reading more fails the suite.
- Milliseconds on the emulator have no network latency, so only reads / writes / round trips are authoritative. **Real latency on Vercel bom1 ↔ Firestore asia-south1 was not measured.**

**Tests:** emulator `npm run test:firebase` **114/114** (19 files; +27 in Batch 5: storage 9, jobs 9, cache 3, perf 2, stores +1 scenario, etc.). Unit 119/119. `tsc`: only the 14 pre-existing test-file errors. ESLint 0 errors. `npm --prefix functions run build` passes.
- Cache safety (`batch5-cache.test.ts`): writes visible on the very next read, a cold instance equals the warm one, one person never sees another's tasks.
- Bugs found and fixed on the way: Server Actions 1 MB body limit; "object missing" mapped to a 404 instead of a retryable signal.

**Expected Firestore cost** (Mumbai Standard: ≈ $0.03 per 100 k reads, $0.09 per 100 k writes — **verify current pricing**): a warm dashboard view ≈ 11 reads ≈ $0.0000033. Typical user day (~150 page views at 5–40 reads) ≈ 3 000 reads ≈ $0.001. The avoidable costs found:
1. Every request still costs 3 reads for the session check (could drop to 1 with a signed cookie + short cache; left unchanged for security).
2. Cold serverless instances reload the task list (≈ 400 reads per instance per task change). Cost grows with task count and instance count; if tasks reach several thousand, move to a stored counter document.
3. **Not optimised yet** (full-collection reads in list services): GRNs, challans, client POs, RFQs, PO lists, Tally records, stock balances, `workspace.projectRows`, planning (all live POs / RFQs), project-scoped accounts; the nightly reconciliation / integrity scans (O(n) reads, some O(n²) CPU). Fine at pilot size; revisit before > ~5 000 documents per collection.
4. The attachments panel reads every file of a record (203 here); paginate if a single record gets > ~200 files.
5. Avoid realtime listeners (none were added); avoid `count()` on large ranges in loops (1 read per 1 000 index entries).

**Not verified (needs the real project)**: signed-URL uploads / downloads and bucket CORS against real GCS; composite indexes (the emulator does not enforce them); deployed Functions, secrets and schedules; real latency from Vercel bom1.

**Owner actions:** apply CORS from `firebase/storage-cors.json` (replace the placeholder origin); deploy indexes and Functions to a **staging** project first; set `JOB_SECRET` (Functions secret **and** Vercel env, same value) and `APP_BASE_URL`; optionally `MAX_DIRECT_UPLOAD_MB` (default 25); enable Public Access Prevention on the bucket. Note: `vercel.json` region `bom1` makes the current PostgreSQL (Supabase Tokyo) deployment slower until cutover — revert the region if you ship before Firebase.

## Batch 6 — Final production-readiness audit (2026-12-05)

Scope: audit only (no new features). Nothing deployed, committed or pushed; no production access of any kind; emulators + a local production build only.

### Verdict: **NO-GO for production today · GO to deploy to a staging Firebase project**

The code, emulator tests, production build and browser checks pass. The remaining blockers are things the emulator **cannot** prove and that are on the critical path of day one: composite indexes on real Firestore, signed-URL uploads / downloads with bucket CORS, real latency, the unexecuted production hardening list, and a real-project dry run of the deployment runbook. None needs new code except the items under "Defects"; all are listed with exact steps in [DEPLOYMENT.md](DEPLOYMENT.md) Phase 0–3. When Phase 0 passes and the owner approves, the verdict becomes GO.

### Test results (actual, this session, Windows, Node 22 emulators, upper-case drive path)

| Gate | Result |
|---|---|
| `tsc --noEmit` | **0 errors** (was 14: stale tests of the removed internal-invoice code; the 4 files are now quarantined, see below) |
| ESLint (`npm run lint`, 25 s) | **0 errors**, 22 warnings (unused variables, style). Bare `npm run lint` used to crash on an unreadable `.audit-tools` folder and then hang walking `.pgdata` / `.audit-pgdata` (20 000+ files) — all now ignored in `eslint.config.mjs` |
| `next build` (production) | **passes** (was failing on the 14 type errors — a deploy blocker) |
| Unit | **121 / 121** (+2: strict page-count regression, readiness gate; +test rewrites for the migrated `search` module) |
| Firebase emulator suite (`npm run test:firebase`) | **117 / 117** (20 files; was 114 at Batch 5) — includes security rules (deny-all, signed-out and signed-in), concurrency (concurrent POs / reservations / payments / bills / uploads), stock integrity and financial reconciliation, Batch 6 audit tests (3) |
| Real app smoke (`npm run firebase:smoke`, dev server on emulators) | **102 screens + 10 PDFs** OK, no error pages, job / upload endpoint authentication as expected |
| Browser, production build, real forms (Playwright) | see matrix below |
| PostgreSQL integration suite | **not run** (needs local PostgreSQL; it did not start in this environment during Batch 4). It does **not** prove anything about Firebase and was not used as evidence |

Inventory and financial reconciliation: asserted clean by `batch3-workflow`, `batch4-workflow` and `accounts` tests, and cross-checked by hand in the browser: received ₹13,000 = bill ₹7,965 settled + ₹5,035 advance; unbilled ₹2,655 = ₹10,620 − ₹7,965; stock 55 = 30 warehouse + 25 at site, 15 still incoming on the PO.

### Defects found and fixed in this audit

1. **`next build` failed** (14 type errors in 4 stale PostgreSQL integration tests of the removed internal invoice code). Quarantined: excluded in `tsconfig.json` and the `integration` Vitest project; files kept. Equivalent Firebase coverage listed in DATA-MAPPING "Batch 6".
2. **Header search was PostgreSQL-only** → would have broken on Firebase. New `modules/search/service.fs.ts` + dispatcher; `search` and `help` flagged as Firestore-capable (`help` is static JSON). Test: access scope.
3. **Running-bill PDF had a blank second page** when content ended within 4 pt of the margin (found on a real one-item bill). Removed the trailing spacer; regression test (4-row landscape bill is one page); the real app now renders it as 1 page.
4. **User manual pointed to a retired page** (Requisitions): removed from help content, generator script and BUSINESS_WORKFLOW.md; "what changed" section added.
5. `npm run lint` ignore list (see above); smoke script prints PDF page counts.

### Browser coverage matrix (production build on emulators, real clicks / uploads)

| Area | Browser | Also covered by |
|---|---|---|
| Super Admin login; Employee first login + forced password change; disabled user | ✅ | auth tests |
| Clients, suppliers (type toggles), items, brands, brand↔item link, projects, tasks | ✅ | modules tests |
| Sales Order create + confirm (totals incl. GST) | ✅ | sales tests |
| Strict SO quantity limits (PO 70 > shortage 60 refused; challan 40 > 35 authorised refused) | ✅ | procurement, stores, planning tests |
| Material planning (60 to order, traced to SO) | ✅ | planning tests |
| Direct PO (partial 40), mandatory receiving proof (button locked → real upload → confirm), partial receiving (25 of 40) | ✅ | stores tests (server-side proof check) |
| Site challan (dispatch, 18 of 20 received with signed-challan proof, partially-received status) | ✅ | stores tests |
| Cumulative running bill → submit → certify → partial / full client payment → advance | ✅ | billing tests |
| External Tally invoice record (bill link guard, PDF mandatory) | ✅ (duplicate number: emulator, incl. concurrent) | tally-records tests |
| Supplier bill (billed on received qty only), partial payment, over-payment refused | ✅ | payables tests |
| Owner-only stock adjustment (employee has no control) | ✅ | stores tests |
| Employee cannot see another project (project / SO / PO / receipt / PDF) | ✅ | accounts, documents tests |
| PDFs rendered and viewed: running bill, sales order, project accounts (+ GRN, PO, challan, supplier bill page-checked) | ✅ | pdf-layout unit tests |
| Mobile (390 px) — 22 screens, no horizontal overflow | ✅ | — |
| **Not clicked in the browser** (emulator / service tests only): Quotations + client acceptance, optional client PO, optional Rate Enquiry (UI), warehouse-only and office-only POs, Super Admin amending / cancelling a finalized SO as a second user, supplier advance before bill, credit notes, reservation screen, financial reports | ⚠ | respective test files |

The browser run was manual (driven by me through Playwright MCP); it is **not** a repeatable spec. The repo's only Playwright spec (`tests/e2e/phase1-workflow.spec.ts`) is PostgreSQL-based and was not run. `scripts/firebase/browser-env.ts` starts the same empty staging environment (Super Admin + 3 employees) for anyone to repeat it.

### Firebase-only verification

- Server log of the entire browser session on `DATA_BACKEND=firestore`: **0** PostgreSQL / Prisma / Supabase accesses (`lib/db` throws); `DATABASE_URL` is not required (`env.ts`). No page, action, upload, PDF or job used PostgreSQL. Auth = Firebase Auth, files = Cloud Storage.
- Paths **not** exercised at runtime in this audit: report CSV export, WhatsApp share text, the Cloud Functions jobs other than reconcile/reminders through the emulator-tested endpoint, `supplier-portal` token pages (`/quote/[token]`). Their services are Firestore-dispatched and emulator-tested (jobs, reports); the token pages have no browser run.

### Unresolved issues (ranked)

1. **PostgreSQL code and dependencies are still in the build** (`*.pg.ts`, Prisma, `pg`; `prisma generate` runs in `build`/`postinstall`). Deliberate: rollback ([ROLLBACK.md](ROLLBACK.md)). Removing them is a separate, riskless-only-after-soak step; the production runtime does not use them.
2. **Not verifiable on emulators:** composite indexes (23 + queries flagged in Batch 4), signed-URL upload / download + CORS, real latency Vercel `bom1` ↔ `asia-south1`, deployed Functions / secrets / schedules. → Staging, DEPLOYMENT Phase 0.
3. **Production hardening not done** (owner): bucket public-access prevention + versioning, least-privilege service account, key hygiene, Auth settings, API key restriction, PITR / scheduled backups, budget alerts. → DEPLOYMENT Phase 1, 3, 10.
4. `firebase:init` accepts only project `watcon-app-8779f`; a real-cloud staging project needs a deliberate override (DEPLOYMENT Phase 0 step 3).
5. `/material-planning?projectId=<inaccessible project>` shows the generic error page instead of "not found" (no data disclosed).
6. Performance items from Batch 5 remain: full-collection reads in some list services (fine at pilot size; revisit above ~5 000 documents per collection), 3 reads per request for the session check.
7. PostgreSQL integration suite not re-run (the 5 known failing tests of the baseline are unrelated to Firebase).
8. Not done by design: commit, push, deploy, production init, any production write. `git mv` of `modules/search/service.ts` → `service.pg.ts` is staged in the index (not committed).

### Owner actions (in order)

1. Review this verdict; approve creating a staging Firebase project.
2. Follow [DEPLOYMENT.md](DEPLOYMENT.md) Phase 0 on staging; send back any index / CORS / latency findings.
3. Tag the last PostgreSQL release in git (`pre-firebase-cutover`) before committing the migration.
4. Only then approve Phase 1–10 for production, one phase at a time.

## Log

- 2026-12-04 — Batch 1 complete. Nothing deployed, committed or pushed; no production writes.
- 2026-12-04 — Batch 2 complete (auth + masters + tasks). Emulators only; nothing deployed, committed or pushed; no production users or writes.
- 2026-12-04 — Batch 3 complete (sales → planning → procurement → receiving → stores on Firestore). Emulators only; nothing deployed, committed or pushed; no Supabase data imported.
- 2026-12-05 — Batch 4 complete (running bills, Tally records, payments, supplier side, accounts, reports on Firestore). Emulators only; nothing deployed, committed or pushed; no Supabase data imported.
- 2026-12-05 — Batch 5 complete (direct Storage uploads + verified proof, Cloud Functions scheduler, task cache / read optimisation, measured usage). Emulators only; nothing deployed, committed or pushed.
- 2026-12-05 — Batch 6 final audit complete: 4 defects fixed (build, search, PDF page, manual), runbooks written, verdict NO-GO for production / GO for staging. Emulators and a local production build only; nothing deployed, committed or pushed; no production access.

## Batch 7 — private pre-production cloud setup (2026-12-05)

Decisions: no separate staging project; existing `watcon-app-8779f` used privately; protected Vercel Preview; no Supabase data migrated.
- Verified: Firebase / gcloud (`ai@watcon.net`, Owner) / Vercel (`photos-5207/watcon-app`, linked) CLIs. Existing Admin key found at `..\FirebaseSecrets\watcon-admin.json` (outside the repo, project `watcon-app-8779f`, ACL inherited from user folder) — no second key generated.
- Emptiness (read-only, Admin SDK): Firestore 0 collections · Auth 0 users · Storage 0 objects → no company data, safe to proceed.
- Done: `watcon-runtime` service account + least-privilege roles; bucket public-access prevention **enforced**, uniform access **on**, CORS = `http://localhost:3000` only; Firestore **deletion protection on**; `iamcredentials` API enabled (keyless signing/impersonation); Material Planning inaccessible-project → 404; test-data tracker (`npm run testdata`); cloud route-sweep (`npm run test:cloud`); `scripts/vercel/preview-env.ps1` (prepared, not run).
- Verified: rules + storage rules compile (dry-run), 34 composite indexes parsed, `functions` builds, `firebase:check` 7/7 PASS, `tsc` + eslint clean, `watcon-runtime` can read Firestore, administer Auth, sign blobs, list the bucket, and is **denied** project IAM reads.
- Not done (needs approval, see DEPLOYMENT.md "Approval list"): deploy rules/indexes/functions, enable Functions APIs, PITR + scheduled backup, budget alert, Preview env vars, runtime key/WIF, CORS for the Preview origin, Auth domain.

## Batch 8 — keyless cloud, protected Preview, real-cloud tests (2026-12-05)

**Deployed (project `watcon-app-8779f`, region asia-south1; Vercel `bom1`)**
- Firestore rules + 34 composite indexes (all READY) + Storage rules; PITR **on**; daily backup schedule, 14 d retention; deletion protection on.
- Workload Identity Federation (`vercel` pool / `vercel-oidc` provider) → `watcon-runtime`. **No private key was created or uploaded.** Deployed app is keyless; the owner key stays local only (`..\FirebaseSecrets`).
- Cloud Functions Gen 2 (Node 22, min instances 0, max 1–5): `nightlyReconciliation` (read-only report) and `dailyReminders` (mail transport = `console`, nothing leaves the system). `attachmentMaintenance` / `authMaintenance` are **not deployed** (they delete objects/sessions) until go-live. `blockSelfRegistration` removed: public sign-up is disabled at project level instead (no Identity Platform). Both jobs were triggered manually and succeeded.
- Budget `watcon-app-8779f monthly INR 1000` (project-scoped, INR billing account): alerts at 20/50/80/90/100 %, recipient = billing admin `ai@watcon.net` (default IAM recipients).
- Protected Vercel **Preview** `https://watcon-erp-preview.vercel.app` (alias; Deployment Protection on; Production untouched). Preview-only env vars: `scripts/vercel/preview-env.ps1`.
- Initialized: organisation, 9 roles, settings, 28 counters, **temporary Super Admin `cloudtest`** (credentials only in `..\FirebaseSecrets\cloudtest-superadmin.txt`). No employees created.

**Defects found by real-cloud testing and fixed**
1. Vercel runtime: `jwks-rsa@4` needs ESM-only `jose@6` (`ERR_REQUIRE_ESM`) → `overrides: jwks-rsa 3.2.2`; `engines.node = 24.x` (project default was 26).
2. Keyless Firestore built from a second copy of the client → `Timestamp` instance mismatch at login → use `firebase-admin/firestore` `Firestore`.
3. Web API key referrer restriction also blocks the server's own Identity Toolkit calls → server sends `Referer: APP_URL`.
4. Federated principal could impersonate but not `signBlob` (signed URLs 500) → `serviceAccountTokenCreator` on `watcon-runtime` for that single subject.
5. `blockSelfRegistration` could never deploy (blocking functions limit 7 s timeout) → removed (see above).
6. `.vercelignore` too broad (dropped `src/lib/firebase`, then `public/*.png`) → anchored.
7. `/accounts` read each project's settlement sequentially → bounded parallel (2.3 s → ~1.0 s warm with ~45 test projects).
8. Material Planning with an unknown project → 404 page (regression test in `tests/e2e-cloud`).

**Real-cloud test results**
| Check | Result |
|---|---|
| Login / session / API-key referrer / Firestore / Storage / Auth on Preview (keyless) | ✅ |
| Batch 4 workflow on real Firestore + Storage (SO → stock → challan → bills → receipts → Tally → supplier; all reconciliations = 0 errors; duplicate-invoice guard) | ✅ (first, clean run) |
| Direct signed-URL upload (Node + real browser from Preview origin): CORS allow/deny, wrong type refused, write-once, hash-verified completion, signed download, thumbnail | ✅ |
| Screen sweep of 18 screens + supplier-quote token + Material Planning 404 (Playwright on Preview) | ✅ 20/20 |
| Scheduled jobs (both) executed in Mumbai | ✅ |
| Emulator suite 117/117, unit 121/121, `tsc` clean, eslint 0 errors (22 pre-existing warnings), Vercel production build ✅ | ✅ |
| Wider existing suites re-run **no-wipe** against cloud (15 files): 44 / 86 pass | ⚠ the 42 failures are assertions that need an empty database (absolute counters like `PRJ-0001`, fixed invoice numbers, global counts, `clearFirestore`, proxy-mode upload). Seeded `PO/TEST/…` documents and the deliberate balance tamper of `stores.test.ts` now show as org-wide integrity "errors". Not isolated: one procurement `Line 1 is no longer in material planning`. |
| **Not verified on cloud** | UI-driven clicks of quotations/client-PO/RFQ/purchasing variants/reservations/credit notes/SO amendment as 2nd user; physical mobile-camera capture (same upload path as above, 12 MP JPEG/HEIC not tried); PDF visual check on Preview (route renders, bytes not inspected); Functions' scheduled (not manual) firing |

**Performance (Preview, bom1 ↔ asia-south1, from this machine, warm median of 5)**: most screens 95–340 ms; dashboard 254 ms; login → dashboard 2.6–3.2 s (token federation + session); `/accounts` ~1.0 s (was 2.3 s; full-collection reads, revisit above ~5 000 docs); cold function first hit up to 1.2 s.

**Test data** (tracked): baseline `.test-data/baseline.json` (after init) → 3 751 docs, 30 Auth users, 19 objects created by testing. `npm run testdata -- cleanup` is a dry run; executing needs owner approval. **Executing also resets baseline counters to 0.**

**Estimated monthly cost at 10 users** (list prices, to be confirmed on the first invoice): Firestore/Storage/Auth/Functions/Scheduler/Secret Manager within free tiers or a few ₹; PITR + 14 d backups on a few MB ≈ ₹0–20; Artifact Registry (cleanup policy 1 d) ≈ ₹0; Vercel plan cost is separate and unchanged. Expected < ₹300 (budget ₹1 000).
