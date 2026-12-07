# Firebase production deployment runbook

_Written 2026-12-05 (Batch 6 audit). Nothing in this file has been executed. Every step that changes a cloud resource needs the owner's explicit approval. Rollback: [ROLLBACK.md](ROLLBACK.md). Verdict and open issues: [PROGRESS.md](PROGRESS.md) → "Batch 6"._

**Order matters. Do not skip Phase 0.** The emulator does not enforce composite indexes, signed-URL uploads or bucket CORS, so a production deploy without a staging run can fail on first use.

Replace `PROJECT` with the Firebase project id (`watcon-app-8779f` for production), `BUCKET` with `PROJECT.firebasestorage.app`.

## Phase 0 — Staging on real Firebase (required before production)

1. Create a **separate** Firebase project (e.g. `watcon-staging`), Firestore `(default)` Standard in **asia-south1**, a Storage bucket in **asia-south1**, Authentication (email/password). Never reuse the production project for tests.
2. `firebase use --add` → alias `staging`. Deploy there first (Phase 1–3 with `--project staging`), set Vercel **Preview** environment variables to the staging project.
3. The init script is hard-wired to the production project id (`PRODUCTION_PROJECT_ID` in `src/lib/firebase/init.ts`). To initialise staging either run it once with that constant temporarily changed, or create the staging org through the app after adding an equivalent override — **decide with the owner; not implemented**.
4. On staging run the smoke list in Phase 9 plus: upload a receipt photo **from a phone** (signed-URL upload + bucket CORS), open every list screen once (a missing composite index shows as a `FAILED_PRECONDITION` error with a console link that creates it — add it to `firebase/firestore.indexes.json` and redeploy), run `POST /api/internal/jobs/reconcile`.
5. Measure real latency Vercel `bom1` ↔ Firestore `asia-south1` (dashboard, task list, receipt posting). Not measured so far.

## Phase 1 — Production project hardening (once)

```bash
firebase login
firebase use prod              # project watcon-app-8779f (.firebaserc)
```

Console → **Authentication → Settings**: disable "Enable create (sign-up)"; enable email enumeration protection; password policy min 10, letter + number; **Authorized domains**: remove everything except the production domain (and `localhost` only on staging).
Google Cloud Console → **APIs & Services → Credentials**: restrict the browser API key to *Identity Toolkit API* + the production HTTP referrers.
Optional (recommended): upgrade Authentication to Identity Platform so the blocking function `blockSelfRegistration` can be deployed (the app already refuses self-registered accounts; this is a second wall).

Service account (least privilege, **not** the default Editor account): create `watcon-runtime@PROJECT.iam.gserviceaccount.com` with roles *Cloud Datastore User*, *Storage Object Admin* (on `BUCKET` only), *Firebase Authentication Admin*, *Service Account Token Creator* (on itself, for signed URLs). Create **one** key, store it outside any repo/synced folder, delete other copies (e.g. in Downloads).

## Phase 2 — Rules and indexes

```bash
firebase deploy --only firestore:rules,storage --project prod     # deny-all rules (browsers never touch data)
firebase deploy --only firestore:indexes --project prod           # wait until all show "Enabled" in the console
```

Verify in the console that both rules files read `allow read, write: if false`. Index building on an empty database is instant.

## Phase 3 — Storage protection and CORS

```bash
gsutil cors set firebase/storage-cors.json gs://BUCKET           # first replace YOUR-PRODUCTION-DOMAIN; remove http://localhost:3000
gcloud storage buckets update gs://BUCKET --public-access-prevention --uniform-bucket-level-access
gcloud storage buckets update gs://BUCKET --versioning --soft-delete-duration=30d   # recovery of deleted / overwritten proof
```

Add a lifecycle rule that deletes **non-current** versions after 90 days (cost control): console → Bucket → Lifecycle.

## Phase 4 — Cloud Functions

```bash
cd functions && npm ci && cd ..
firebase functions:secrets:set JOB_SECRET --project prod      # ≥ 32 random chars; keep the SAME value for Vercel
firebase deploy --only functions --project prod               # prompts for APP_BASE_URL = https://your-domain (no trailing slash)
```

Schedules created: `nightlyReconciliation` 02:15, `attachmentMaintenance` 03:30, `authMaintenance` 03:45, `dailyReminders` 08:30 (IST). They call `POST /api/internal/jobs/{job}` with the secret, so **deploy the web app first** (Phase 5) or the first runs return 5xx (they retry twice, then wait for the next day).
`blockSelfRegistration` is deployed only if Identity Platform is enabled.

## Phase 5 — Vercel

Project settings → **Functions Region: Mumbai (bom1)** (also pinned in `vercel.json`). Environment variables, **Production** scope, sensitive values marked *Sensitive*:

| Variable | Value |
|---|---|
| `DATA_BACKEND` | `firestore` |
| `NEXT_PUBLIC_FIREBASE_API_KEY`, `_AUTH_DOMAIN`, `_PROJECT_ID`, `_STORAGE_BUCKET`, `_MESSAGING_SENDER_ID`, `_APP_ID` | from Firebase console → Project settings → Web app |
| `NEXT_PUBLIC_FIREBASE_USE_EMULATORS` | `false` |
| `FIREBASE_PROJECT_ID`, `FIREBASE_STORAGE_BUCKET`, `FIREBASE_REGION` | `PROJECT`, `BUCKET`, `asia-south1` |
| `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` | from the runtime service-account key (private key may use literal `\n`) |
| `JOB_SECRET` | same value as the Functions secret |
| `APP_URL` | public https URL (required in production; builds reset links) |
| `MAIL_TRANSPORT=smtp`, `SMTP_*`, `MAIL_FROM` | real mail account (otherwise reset emails are only logged) |
| `APP_TIMEZONE`, `NEXT_PUBLIC_APP_TIMEZONE` | `Asia/Kolkata` |
| `SESSION_IDLE_HOURS`, `SESSION_MAX_DAYS` | `12`, `7` (capped at 14 on Firebase) |

**Do not set** `DATABASE_URL`, any Supabase variable, or `BOOTSTRAP_*` (init runs from your own machine). Build command stays `npm run build`; `prisma generate` still runs because the PostgreSQL code is kept for rollback, it needs no database. Do **not** upload `GOOGLE_APPLICATION_CREDENTIALS`.
Deploy a **Preview** first and sign in on it with staging. Production deploy only after Phase 6–8.

## Phase 6 — Confirm production is empty (read-only)

```bash
# with GOOGLE_APPLICATION_CREDENTIALS in .env.local
npm run firebase:check        # prints counts / booleans only, never writes
```

Expect: no organisation, no users, no business collections. If anything exists, **stop** and ask the owner; never delete production data from a script without approval.

## Phase 7 — Fresh Super Admin and essential settings (one time, owner present)

```powershell
$env:BOOTSTRAP_ORG_NAME="WATCON"; $env:BOOTSTRAP_ADMIN_NAME="…"; $env:BOOTSTRAP_ADMIN_EMAIL="…"
$env:BOOTSTRAP_ADMIN_USERNAME="…"; $env:BOOTSTRAP_ADMIN_PASSWORD="<strong, ≥ 10 chars, letter + number>"
$env:FIREBASE_INIT_CONFIRM="watcon-app-8779f"
npm run firebase:init -- --production
Remove-Item Env:BOOTSTRAP_ADMIN_PASSWORD
```

Creates only: the organisation, 9 roles + permissions, company / numbering / approval defaults, system locations (Central Warehouse, Office, in transit), counters, **one** Super Admin. No clients, items, projects or test records. Re-running is a no-op. The password is never printed; change it at first sign-in if it passed through chat or shell history.

## Phase 8 — Employees

Sign in as the Super Admin → **Team members → New**: name, work email, username, role, department, temporary password. The employee is forced to choose their own password at first sign-in (verified in the browser). Give project access by adding them as project members/managers. Never create users in the Firebase console (they would be refused anyway).

## Phase 9 — Post-deployment smoke test (production, owner present, **no business data left behind**)

1. `GET /api/health` → `{"status":"ok","db":"up"}`.
2. Super Admin signs in; wrong password shows the generic error; `/dashboard` loads; sign out → `/login`.
3. Settings → company profile + logo (this is real company configuration, not a test record).
4. A direct URL of a non-existent record shows "Page not found".
5. `POST /api/internal/jobs/reconcile` with `Authorization: Bearer $JOB_SECRET` → 200; the same call without the header → 401.
6. **Do the destructive / record-creating checks on staging, not production**: throwaway employee (forced password change, sees no projects, deactivation bounces the old session), header search, phone upload / download / archive of a document, a full SO → PO → receipt → bill → payment walk. Production keeps to steps 1–5 so it stays free of test business records. (Employees and projects cannot be hard-deleted — history is kept by design — so a throwaway record in production is permanent.)
7. Firebase console → Usage: reads/writes are tiny; Functions logs show the schedules; Authentication shows only the intended users.

## Phase 10 — Backups, recovery and billing alerts (before onboarding)

```bash
gcloud firestore databases update --database='(default)' --enable-pitr --project PROJECT        # 7-day point-in-time recovery
gcloud firestore backups schedules create --database='(default)' --recurrence=daily  --retention=14d --project PROJECT
gcloud firestore backups schedules create --database='(default)' --recurrence=weekly --day-of-week=SUNDAY --retention=12w --project PROJECT
gcloud billing budgets create --billing-account=ACCOUNT_ID --display-name="WATCON monthly" --budget-amount=50USD \
  --threshold-rule=percent=0.5 --threshold-rule=percent=0.9 --threshold-rule=percent=1.0
```

(Budget amount is a placeholder — size it from the usage figures in PROGRESS Batch 5.) Test a restore **once on staging** (`gcloud firestore databases restore` to a new database id) so the procedure is known before it is needed.

## Phase 11 — Company onboarding

Only now enter real masters (clients, suppliers, items, brands, locations), then real projects and Sales Orders. Keep the previous (PostgreSQL) deployment untouched and read-only for the rollback window ([ROLLBACK.md](ROLLBACK.md)).

## Pre-production on the existing project (2026-12-05 update)

State: see PROGRESS.md Batch 7. Production Vercel deployment (`watcon-80n53n285`, PostgreSQL/Supabase) and Production env vars are **unchanged**; Preview inherits the old Postgres vars, which Firestore mode refuses to use.

### Approval list (nothing below has been run)
1. `firebase deploy --only firestore:rules,firestore:indexes,storage --project watcon-app-8779f` (free; indexes take minutes)
2. Enable APIs: `gcloud services enable cloudfunctions.googleapis.com cloudbuild.googleapis.com run.googleapis.com artifactregistry.googleapis.com eventarc.googleapis.com cloudscheduler.googleapis.com secretmanager.googleapis.com --project watcon-app-8779f`
3. `firebase functions:secrets:set JOB_SECRET --project watcon-app-8779f` then `firebase deploy --only functions --project watcon-app-8779f` (region asia-south1 = Mumbai; billable but tiny)
4. PITR (billable storage): `gcloud firestore databases update --database="(default)" --enable-pitr --project watcon-app-8779f`
5. Daily backup, 14 d retention (billable): `gcloud firestore backups schedules create --database="(default)" --recurrence=daily --retention=14d --project watcon-app-8779f`
6. Budget alert (needs owner's amount): `gcloud services enable billingbudgets.googleapis.com` then `gcloud billing budgets create --billing-account=0150BA-F74C55-681B11 --display-name=watcon-monthly --budget-amount=<INR amount> --threshold-rule=percent=0.5 --threshold-rule=percent=0.9 --threshold-rule=percent=1.0`
7. Runtime credential for Preview: **preferred** keyless Vercel-OIDC → Workload Identity Federation (needs a small `admin.ts` change, free); **fallback** `gcloud iam service-accounts keys create C:\Users\Admin\Desktop\Sana\FirebaseSecrets\watcon-runtime.json --iam-account=watcon-runtime@watcon-app-8779f.iam.gserviceaccount.com` (then rotate/delete the broad `firebase-adminsdk` key).
8. Preview env: `powershell -File scripts/vercel/preview-env.ps1 -WhatIf`, then without `-WhatIf` (Preview scope only).
9. Preview deploy (protected, `bom1` from `vercel.json`): `vercel deploy` (no `--prod`). Then add its origin to CORS (`firebase/storage-cors.json` → `gcloud storage buckets update gs://watcon-app-8779f.firebasestorage.app --cors-file=...`) and the Auth authorized domains (Identity Toolkit config PATCH `authorizedDomains`).
10. Initialize the owner only after step 9 passes: `npm run firebase:init` (needs your approval + owner credentials).

### Test loop
`npm run testdata -- snapshot` (done, empty baseline) → test on Preview → `npm run testdata -- cleanup` (dry run) → `... --execute --confirm=DELETE-TEST-DATA`. Create `.test-data/LIVE` on go-live to disable cleanup. Browser sweep: `BASE_URL=… E2E_USER=… E2E_PASS=… [VERCEL_BYPASS_SECRET=…] npm run test:cloud`.

## Status after Batch 8 (2026-12-05) — what was actually run

Done: items 1–9 of the former approval list (rules, 34 indexes READY, Functions APIs, secrets, 2 Functions, PITR, daily 14-day backup, ₹1 000 budget), keyless WIF, Preview env vars (Preview only), protected Preview deploy + alias, CORS / Auth domain / API-key referrers for the alias, init + temporary Super Admin.

Repeat deploys (Preview only, never `--prod`):
```
vercel deploy --yes                                    # prints the unique URL
vercel alias set <that-url> watcon-erp-preview.vercel.app
```
Functions: `firebase deploy --only "functions:watcon:nightlyReconciliation,functions:watcon:dailyReminders" --project watcon-app-8779f` (`functions/.env.watcon-app-8779f` holds `APP_BASE_URL`, git-ignored).
Cloud checks: `. .\scripts\firebase\cloud-env.ps1; npm run test:cloud-workflows` (real project, no wipe — run on a clean baseline, one file at a time) and `BASE_URL=… E2E_USER=… E2E_PASS=… VERCEL_BYPASS_SECRET=… npm run test:cloud`; timings: `node tests/e2e-cloud/perf-sweep.mjs`.

### Recovery copies and test data
PITR keeps 7 days of versions; scheduled backups 14 days. After cleanup, test records remain **recoverable** in those copies until they expire (≤ 7 d PITR, ≤ 14 d backups, 7 d Storage soft-delete). Nothing needs doing: they age out by themselves; do not restore from them. To get a copy-free start, run cleanup first and wait 14 days, or accept that the copies expire before real data is entered.

### Before production (not done — each needs approval)
1. Approve + run test-data cleanup (dry run shows 3 751 docs, 30 users, 19 objects); re-run single workflow files on the clean baseline.
2. Production federation: add a `production` subject + extend the provider condition; Production env vars; deploy `--prod` of a reviewed commit (commit/tag first; keep `pre-firebase-cutover`).
3. Remove temporary Super Admin; create the real owner (`npm run firebase:init` with real credentials); deploy the maintenance sweeps; add the production origin to CORS / Auth domains / API-key referrers; dedicated Functions service account.
4. Vercel project Node setting is still 26.x; `package.json` pins `24.x` (Production's next build will use 24.x).
