# Firebase Migration — Plan

_Created 2026-12-04 (Batch 1). Companion docs: [PROGRESS](PROGRESS.md) · [DATA-MAPPING](DATA-MAPPING.md) · [SECURITY](SECURITY.md) · [LEARNING-NOTES](LEARNING-NOTES.md)._

## Goal

Replace Supabase PostgreSQL + Prisma with Firebase (Firestore, Authentication, Cloud Storage, Cloud Functions) **without changing** the UI/UX, business rules (`docs/workflow-v2/BUSINESS-RULES.md`), PDF templates or workflows.

- **Fresh start:** no Supabase data is migrated (all of it is test data). Supabase and Prisma stay untouched until cutover.
- **Fast loading is the top priority** (see "Performance design").

## Fixed decisions

| Topic | Decision |
|---|---|
| Project | `watcon-app-8779f`, Firestore `(default)` Standard, Storage bucket `watcon-app-8779f.firebasestorage.app` — all `asia-south1` (Mumbai) |
| Data access | **Server-only.** Next.js Server Components / Actions use the Admin SDK. Browsers never touch Firestore / Storage (rules deny everything). Same trust model as today. |
| Browser SDK | Authentication only (`firebase/auth`, in-memory persistence) |
| Backend switch | `DATA_BACKEND=postgres\|firestore` for the **whole** deployment — never per module (`src/lib/backend.ts`) |
| Numbers | Scaled integers (paise, milli-units, rate ×10⁴, pct ×10²) — `src/lib/firebase/numbers.ts` |
| Tenancy | Everything under `orgs/{orgId}/…` |
| Functions | 2nd gen, TypeScript, `asia-south1`, background work only (no user-facing request path) |
| Tests | Firebase Local Emulator Suite, project `demo-watcon` (cannot reach production) |

## Batches

| # | Batch | Scope |
|---|---|---|
| 1 | **Foundation** ✅ | SDK init, config, backend switch, rules, indexes, emulators, Functions skeleton, attachment service, docs |
| 2 | **Auth, administration & masters** ✅ | Firebase Auth sign-in (username → email), session cookies + per-device registry, users / roles / permissions / settings, rate limit, password reset, Super Admin initialization (emulator only). _Owner request 2026-12-04 added:_ departments, members, projects + assignments, tasks, parties, items / brands / item-brands / categories, locations, dashboard, task reports + WhatsApp, notifications |
| 3 | Shared services | Payment terms, attachments UI wiring (documents module), project documents tab, search, commercial activity timelines (masters moved into Batch 2) |
| 4 | Inventory engine | Stock balances, movements ledger, reservations, counts, adjustments (owner-only), integrity audit — all transactional + idempotent |
| 5 | Sales | Client quotations, client POs, Sales Orders, amendments (Super Admin), milestones, SO → requirement sync |
| 6 | Planning & procurement | Requirements / allocations (no double ordering), PR, RFQ, supplier quotations, POs |
| 7 | Receiving & stores | GRN with mandatory proof (uses Batch 1 attachments), site challans, site receipts, write-offs |
| 8 | Billing & accounts | Running bills, invoice records, credit notes, client / supplier payments + allocations, supplier bills, project / SO / PO summaries |
| 9 | Remaining modules | Insights / commercial reports, search, help, PDFs wired to Firestore read models; task `summaries` + search tokens if volumes require |
| 10 | Cutover | Vercel env + region `bom1`, deploy rules / indexes / Functions, bucket hardening, smoke test on production with owner, `DATA_BACKEND=firestore`; later remove Prisma / Supabase |

Each batch: implement behind the `firestore` backend → mark the module migrated in `MODULES` → port its integration tests to the emulator → update PROGRESS.

## Performance design

- **Region:** Firestore, Storage, Functions in Mumbai. At cutover move Vercel functions from `hnd1` (Tokyo, next to Supabase today) to **`bom1`** — same-city round trips (~2–5 ms instead of ~150 ms). Not changed now: it would slow the live Postgres app.
- **Cold starts:** Admin SDK uses the REST transport (`preferRest`), loaded lazily; browser bundle carries only `firebase/auth`.
- **Few reads per screen:** document lines embedded in their header (one read per document); list screens read one page (25–50) with cursor pagination; totals via `count()` aggregations, not by reading rows.
- **Read models:** `summaries/*` documents (project accounts, SO / PO financials, dashboard counters) updated **in the same transaction** as the business write → dashboards read 1 document instead of scanning.
- **Indexes:** every query has a matching composite index (added per batch in `firebase/firestore.indexes.json`); large unqueried fields are excluded from indexing to make writes cheaper.
- **Caching:** per-request memoisation (`React.cache`) for user / role / settings; org reference data (items, brands, locations) may use tagged server caching invalidated on write. Never a cross-user cache of permission-scoped data (same rule as today).
- **Files:** downloads via short-lived signed URLs straight from the Mumbai bucket (no 4.5 MB Vercel response limit, no function time).
