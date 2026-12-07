# Rollback plan

_Written 2026-12-05 (Batch 6 audit). Not executed._

## What is preserved

| Item | State |
|---|---|
| Previous application version (PostgreSQL + Prisma + Supabase) | Still in this repository: every module keeps its `*.pg.ts` implementation; `DATA_BACKEND=postgres` (the default) selects it. **Tag the last PostgreSQL-only release in git before the cutover commit** (`git tag pre-firebase-cutover <commit>`; not done — no commit was made). |
| Supabase project | Must **not** be deleted or paused-and-forgotten. Keep it for at least 60 days after go-live. It contains only test data, so it is a code rollback, not a data rollback. |
| Previous Vercel deployment | Vercel keeps every deployment; "Promote to Production" on the last PostgreSQL deployment is the fastest rollback. Do not delete it. |
| `prisma/`, `src/generated/prisma`, `pg`, `@prisma/*` dependencies | Intentionally **not** removed in the audit (see PROGRESS Batch 6, issue 1). Remove them only after the soak period below. |

## Rollback triggers

Roll back (or pause onboarding) if, in the first week: data is wrongly written or lost; any user sees records they should not; stock or financial reconciliation (`/api/internal/jobs/reconcile`, "Accounts" dashboard) reports a mismatch that is not explained; uploads or sign-in are broken for more than ~1 hour; costs are far above the Batch 5 estimate.

## Procedure A — application rollback (minutes)

1. Vercel → Deployments → the last PostgreSQL deployment → **Promote to Production**. Its environment variables are stored with that deployment's project settings; if they were changed, restore `DATA_BACKEND=postgres` (or remove it), `DATABASE_URL` (Supabase *Session pooler* string), remove nothing else.
2. Firebase Console → Functions: delete or disable the four schedules (they would call the old app and get 404/401): `firebase functions:delete nightlyReconciliation dailyReminders attachmentMaintenance authMaintenance --project prod`.
3. Leave Firestore and Storage as they are (read-only evidence). Do not delete them.
4. Tell users: business records entered on Firebase during the window are **not** in the PostgreSQL app. Export what is needed first (see B).

## Procedure B — keep the Firebase data

Before switching back, export what was recorded since go-live so it can be re-entered or re-imported:
`gcloud firestore export gs://BUCKET/exports/$(date +%F) --project PROJECT` (all collections), and download the Storage prefix `orgs/` (`gsutil -m cp -r gs://BUCKET/orgs ./backup-orgs`). There is **no automatic Firestore → PostgreSQL migration**; that would be a separate, approved piece of work. This is why the go-live should start with a short pilot (a few real projects) rather than the whole company.

## Procedure C — data recovery on Firebase (not a rollback)

- Wrong or deleted Firestore data within 7 days: use point-in-time recovery (Firestore docs: "Recover data using PITR" — read the data as of a timestamp, or clone it into a **new** database id with `gcloud firestore databases clone`; check the current gcloud syntax first), compare, copy back selectively.
- Older: restore from the scheduled backup (`gcloud firestore backups list`, `gcloud firestore databases restore --source-backup=…`) to a new database id.
- Deleted or overwritten attachment: Storage object versioning + 30-day soft delete (`gcloud storage restore gs://BUCKET/orgs/...#GENERATION`). The app never overwrites objects and only archives attachments, so loss requires console / API deletion.

## After the soak period (≥ 60 days, owner approval)

1. Final export of Supabase for the archive, then pause/delete the Supabase project.
2. Remove the PostgreSQL implementation: `*.pg.ts`, `prisma/`, `src/generated/prisma`, `src/lib/db`, `DATA_BACKEND` switch, `pg`, `@prisma/*`, `@node-rs/argon2` (if unused), `prisma generate` from `build` / `postinstall`; delete the quarantined PostgreSQL test files. Re-run tests, build and the browser checks after each removal.

## Pre-production additions (2026-12-05)
- Git: tag `pre-firebase-cutover` preserved; nothing committed or pushed. Production Vercel deployment untouched, so rollback of production is "do nothing".
- Hardening is individually reversible: PAP `gcloud storage buckets update gs://watcon-app-8779f.firebasestorage.app --no-public-access-prevention`; deletion protection `gcloud firestore databases update --database="(default)" --no-delete-protection` (required before any intentional database delete); CORS: re-apply the previous file (it was empty).
- `watcon-runtime`: `gcloud iam service-accounts delete watcon-runtime@watcon-app-8779f.iam.gserviceaccount.com` (removes its bindings).
- Test data: `npm run testdata -- cleanup --execute --confirm=DELETE-TEST-DATA` returns Firestore/Auth/Storage to the empty baseline (disabled once `.test-data/LIVE` exists).
- Preview env vars: `vercel env rm <NAME> preview`.

## Batch 8 additions (2026-12-05)
- **Production is untouched**: no Production env var or deployment changed (Preview env vars were written with `--force` on the *Preview* target only; the former shared entries were split, Production copies are unchanged). Rollback of production = do nothing; git tag `pre-firebase-cutover` preserved; nothing committed/pushed.
- Remove Preview: `vercel alias rm watcon-erp-preview.vercel.app`; `vercel env rm <NAME> preview` (names in `scripts/vercel/preview-env.ps1`; Preview then falls back to nothing for those names).
- Functions: `firebase functions:delete nightlyReconciliation dailyReminders --region asia-south1 --project watcon-app-8779f --force`; secrets: `firebase functions:secrets:destroy JOB_SECRET` / `PROTECTION_BYPASS`.
- Keyless: `gcloud iam workload-identity-pools delete vercel --location global --project watcon-app-8779f` (revokes federation immediately); remove the two subject bindings from `watcon-runtime` if kept.
- Budget: `gcloud billing budgets delete dcca625e-bb79-4c0c-81af-05a55b2e6cc7 --billing-account=0150BA-F74C55-681B11`. Backups: `gcloud firestore backups schedules delete <id> --database="(default)"`. PITR off: `gcloud firestore databases update --database="(default)" --no-enable-pitr` (deletion protection must be off only for deliberate deletes).
- API key / Auth domains / CORS: re-apply the previous values documented in SECURITY.md (CORS was empty; referrers none; domains `localhost`, `*.firebaseapp.com`, `*.web.app`). Public sign-up: `client.permissions.disabledUserSignup=false` via Identity Toolkit config only if ever needed.
- Test data: `npm run testdata -- cleanup --execute --confirm=DELETE-TEST-DATA` (needs owner approval; resets baseline counters).
- Code changes of this batch are uncommitted: `src/lib/firebase/{admin,keyless,identity,config}.ts`, `functions/src/*`, `package.json` (engines, overrides, 3 deps), `vitest.config.mts`, `tests/firebase-cloud/*`, `tests/e2e-cloud/*`, `.vercelignore`.
