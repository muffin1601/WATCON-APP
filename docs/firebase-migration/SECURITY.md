# Firebase Security Architecture

_Batch 1, extended in Batch 2 (authentication). Principle: **deny by default**, all data access server-side, nothing weaker than the current PostgreSQL app._

## Trust model

```
Browser ──(Firebase Auth: email + password)──▶ Firebase Auth
   │  ID token (short-lived)
   ▼
Next.js server (Vercel) ── verifies token → httpOnly session cookie ── permission checks in services
   │  Admin SDK (service account, server-only)
   ▼
Firestore + Cloud Storage (rules: deny everything to clients)
```

- **Browsers never read or write Firestore or Storage.** `firebase/firestore.rules` and `firebase/storage.rules` deny every path. Proven by `tests/firebase/security-rules.test.ts` (signed-out and signed-in clients are refused, even for documents that exist).
- **All authorization stays in the app's services** (roles, permissions, project visibility, Super Admin-only actions, proof rules) — the same checks as today, now reading Firestore via the Admin SDK.
- Opening any client path later requires a reviewed rule **plus** emulator tests.

## Keeping the Admin SDK off the browser

- `src/lib/firebase/admin.ts` and `attachments.ts` start with `import "server-only"` → importing them from a Client Component fails the build.
- `src/lib/firebase/client.ts` is `client-only` and loads **only** `firebase/auth`.
- `tests/unit/firebase-bundle-guard.test.ts` fails if a `"use client"` file imports `firebase-admin` or the server modules, or if any `NEXT_PUBLIC_*` variable names a secret.
- `firebase-admin` is on Next.js' built-in server-external list (never bundled).

## Credentials

| Where | How |
|---|---|
| Local | `GOOGLE_APPLICATION_CREDENTIALS` = absolute path to the JSON **outside the repo** (`..\FirebaseSecrets\watcon-admin.json`) |
| Vercel | `FIREBASE_CLIENT_EMAIL` + `FIREBASE_PRIVATE_KEY` (encrypted env vars, Production scope only) |
| Tests / emulators | none — `scripts/firebase/emulators.mjs` strips credential variables |

- `.gitignore` covers `.env*`, `/FirebaseSecrets/`, `*firebase-adminsdk*.json`, `*service-account*.json`, `watcon-admin.json`.
- `NEXT_PUBLIC_FIREBASE_*` values are identifiers, not secrets. Restrict the web API key in Google Cloud Console to the Identity Toolkit API and the app's domains.
- Nothing prints secrets: `npm run firebase:check` reports booleans / counts only.

## Production-safety guards (code)

- Emulators configured ⇒ project id **must** start with `demo-` (Firebase guarantees demo projects have no cloud resources).
- Partial emulator config (e.g. only Firestore) is refused — it would send Auth / Storage calls to production.
- Under Vitest / `NODE_ENV=test`, Firebase refuses to start without emulators.
- `DATA_BACKEND` is global; PostgreSQL refuses connections in firestore mode, Firestore services refuse in postgres mode — no silent mixing.

## Storage (attachments)

- Private bucket; no download tokens / public URLs are created. Objects at `orgs/{org}/attachments/{entityType}/{entityId}/{attachmentId}` (server-generated parts only).
- Type sniffed from bytes; size limit `MAX_UPLOAD_MB` (default 4); never overwrites (`ifGenerationMatch: 0`); SHA-256 stored and re-verified on read.
- Downloads: streamed by the server, or V4 signed URLs valid ≤ 15 minutes **after** the access check.
- Archive only (bytes kept); proof on finalized records is `locked`. Orphan objects (metadata transaction failed after upload) are reported daily by the `attachmentOrphanReport` function (read-only).

## Direct uploads, thumbnails, branding & jobs (Batch 5)

- **Upload sessions** (`orgs/{org}/uploadSessions/{id}`, states OPEN → COMPLETED / REJECTED / EXPIRED). `start` runs the full permission check (same resolver as downloads) and fixes the target object path server-side; the browser never chooses a path. The signed V4 **PUT** URL is bound to that exact object, content type and a 30-minute expiry; objects are write-once (`ifGenerationMatch:0`), so a leaked URL cannot overwrite anything. `complete` re-reads the stored object: size, sniffed MIME (never the browser's claim) and SHA-256 must match, otherwise the object is deleted and the session REJECTED. Only the user who started a session can complete or cancel it. Size limit `MAX_DIRECT_UPLOAD_MB` (default 25); types limited to PDF, JPEG, PNG, WebP, HEIC, XLSX, CSV.
- **No public URLs / tokens anywhere.** Download = access check first, then stream (≤ 4 MB) or a **60-second** signed GET redirect. Thumbnails are authorised like the file and cached privately in the bucket (`thumbObjectPath`).
- **Proof is verified, not trusted**: receiving / delivery proof must exist in Storage with matching size and hash and live at that record's own path (`assertProofStored`, `findBrokenAttachments`); a deleted or substituted object blocks submit / post.
- **Branding images** (logo, signature, stamp) are content-addressed private objects, served through `/api/branding/{kind}` after sign-in (they appear on letterheads, not secret, but still not public). The org document keeps only the reference.
- **Internal job endpoint** `POST /api/internal/jobs/{job}`: Bearer `JOB_SECRET` (≥ 32 chars, constant-time comparison; 503 when unset, 401 when wrong), job names whitelisted, runs under `runJobOnce` lease so a retry or leaked repeat does nothing twice. It uses no cookie session: `proxy.ts` lists `/api/internal/jobs` as public **only so the cookie check does not block the scheduler** — the bearer secret is the sole credential (no CORS headers are sent). Rotate the secret in Functions **and** Vercel together.
- **Cloud Functions** hold no business logic and no data access except housekeeping of expired sessions; they cannot approve, post or delete anything an ERP user could not.
- **Server Actions body limit** raised to 4.5 MB (Vercel's own request cap); larger files must use the direct-upload path.
- Still to do by the owner: CORS on the bucket for the production origin only (`firebase/storage-cors.json`), Public Access Prevention, and a staging run of signed URLs (not exercised on the emulator).

## Authentication (Batch 2)

```
Login form ──Server Action──▶ WATCON server
   1. rate limits (Firestore, per account+IP / account / IP — same limits as PostgreSQL)
   2. username|email → logins/{key} → {uid, orgId}
   3. Firebase Auth REST signInWithPassword (password checked by Google) → ID token
   4. verifyIdToken: uid + orgId claim must match; profile must exist and be ACTIVE
   5. createSessionCookie (≤ 14 days) → cookie "wc_session" = "<random sid>.<firebase cookie>"
      httpOnly · Secure (production) · SameSite=Lax · path=/
   6. orgs/{org}/sessions/{sid} = {userId, cookieHash, idle + absolute expiry} + audit "auth.login"
```

- **Every request** (`getSessionUser`, memoised per request): verify the Firebase cookie signature locally → require the `orgId` claim → read session doc + profile together (`getAll`) → sid must belong to this cookie (`cookieHash`, constant-time compare), not expired, profile ACTIVE → permissions from `roles/{role}` (code catalogue filters; super-admin-only never granted to others).
- **Every 5 minutes per session** the server also asks Firebase (`verifySessionCookie(…, checkRevoked=true)`) — catches accounts disabled or tokens revoked outside WATCON.
- **Logout** deletes that device's session doc (other devices stay signed in, as on PostgreSQL).
- **Disable employee** → Firebase `disabled=true` + all session docs deleted + refresh tokens revoked; sign-in then fails with the generic error. **Role change**, **admin reset link**, **admin password reset**, **password reset** → all sessions revoked. **Change password** → all sessions revoked, then a fresh cookie is issued for the current device.
- **Password reset**: Firebase issues a single-use code (`generatePasswordResetLink`); WATCON emails its own `/reset-password?token=<code>` link (same page as today) and applies it server-side after the password policy check. Codes are valid **1 hour** (PostgreSQL: 30 min self-service / 24 h admin links — Firebase does not allow longer).
- **Generic errors**: unknown user, wrong password and *disabled account* all return "Invalid email/username or password." — Firebase reports `USER_DISABLED` before checking the password, so revealing it would confirm the account exists. (PostgreSQL showed "deactivated" only after a correct password; on Firebase a disabled user sees the generic message.)
- **Employees never use the Firebase Console**: accounts are created, edited, disabled and reset only in WATCON (Team members), by holders of `members.manage`; administrators only by a Super Admin.

### Unauthorized registration

The web API key is public, so anyone can call Firebase's sign-up endpoint. Two walls:

1. **App (always on, tested):** an Auth account without the `orgId` custom claim, a `logins` entry and an ACTIVE profile in that org cannot sign in or validate a session. Claims are only set by the Admin SDK (server).
2. **Blocking function `blockSelfRegistration`** (`functions/src/index.ts`, `beforeUserCreated`) rejects every client-side sign-up; Admin SDK creation does not trigger it. Needs Firebase Authentication with Identity Platform — **not deployed**.

Owner action: in Firebase Console → Authentication → Settings → User actions, **disable "Enable create (sign-up)"** (stops the endpoint entirely) and enable **email enumeration protection**.

### Super Admin initialization

`npm run firebase:init` (`src/lib/firebase/init.ts`): credentials only from `BOOTSTRAP_ADMIN_*` env vars, validated against the password policy, never printed (email masked). The Super Admin is created only if none exists, inside a transaction on `system/bootstrap` — two concurrent runs cannot both succeed. Refuses a real project unless `--production` **and** `FIREBASE_INIT_CONFIRM=watcon-app-8779f`. Not run against production.

## Recommended before cutover (owner actions — not done)

1. Bucket: enable **Public Access Prevention = enforced** and **Uniform bucket-level access** (currently `inherited` / off; rules already deny clients, this adds a second wall).
2. Create a dedicated runtime service account with least privilege (Cloud Datastore User, Storage Object Admin on this bucket, Firebase Authentication Admin, Service Account Token Creator on itself for signed URLs) instead of the broad `firebase-adminsdk` key; rotate keys yearly.
3. Delete the extra key copy in `Downloads\`; keep one copy outside any repo / synced folder.
4. Restrict the browser API key (APIs + HTTP referrers). Add only the production domain to Auth authorized domains.
5. Enable Firebase Auth email enumeration protection; **disable client sign-up** (User actions); set the Firebase password policy to match `password-policy.ts` (min 10, letter + number); optionally upgrade to Identity Platform and deploy `blockSelfRegistration`.
6. Turn on Firestore point-in-time recovery + scheduled exports (backups) and budget alerts.

## Batch 6 audit (2026-12-05) — what was verified, and how

Method: code review of every API route and server entry point, the real production build (`next build` + `next start`) on the emulators driven by a real browser, and emulator tests that call the services directly (the Admin SDK bypasses security rules, so the service layer is the real wall).

| Check | Result | Evidence |
|---|---|---|
| Firestore / Storage rules deny every client path | ✅ | `security-rules.test.ts` (signed-out and signed-in Web SDK clients read/write nothing, seeded data untouched); rules files are `if false` |
| API routes authenticate | ✅ | `attachments/**`, `branding`, `documents/pdf`, `reports/*`: session required (middleware + `getSessionUser`); `internal/jobs`: Bearer `JOB_SECRET`, constant-time (401/401/200/404 asserted in smoke); `health`: public, no detail; `client-quote/[token]`, `quote/[token]`: 64-hex capability tokens |
| Unauthorized project access | ✅ | Browser: an employee who is not a member gets "Page not found" for the project, its Sales Order, PO and receipt, and 404 for the Sales Order PDF; project list empty. Emulator: accounts, documents, search scope |
| Unauthorized file download | ✅ | Emulator (`batch6-audit`): outsider gets "not found" for a project file and cannot list it |
| Disabled users | ✅ | Browser: owner deactivates → the user's saved session is sent to `/login`, a new sign-in gives the generic error. Emulator: sessions invalid, sign-in refused, re-enable restores |
| First-sign-in password change | ✅ | Browser: every route redirects to `/change-password` until the temporary password is replaced |
| Super Admin-only changes to finalized documents | ✅ emulator / ⚠ browser | Amend / cancel / close / reverse of SO, PO, receipt: emulator tests. Not clicked through as an employee in the browser (see PROGRESS Batch 6, coverage matrix) |
| Owner-only stock adjustments | ✅ | Emulator test + browser: an Admin-role employee has no "Post stock" control; owner posted stock with mandatory reason + evidence |
| Duplicate transactions | ✅ emulator | idempotency keys / deterministic ids: payments, uploads, movements, receipts, Tally numbers (also concurrent) |
| Concurrent stock allocation, excess procurement | ✅ emulator + browser | 4 concurrent POs → 1; concurrent reservations → 1; browser: a PO for 70 against a shortage of 60 is refused, a challan for 40 with 35 authorised is refused with the reason |
| No PostgreSQL / Supabase access at runtime | ✅ | `lib/db` throws in firestore mode; the server log of the whole browser session has zero refusals. `DATABASE_URL` is not required (`env.ts`) |
| Secrets in the browser bundle | ✅ | `firebase-bundle-guard` unit test; `NEXT_PUBLIC_*` are identifiers only |

**Defect found and fixed:** header search (`modules/search`) was PostgreSQL-only and would have failed on Firebase. It now has a Firestore implementation using the same access helpers (project / member visibility), with tests.

**Open security items (owner / staging):** items 1–6 of "Recommended before cutover" above are still not done on the real project (bucket public-access prevention, least-privilege service account, key hygiene, API key restriction, Auth settings, backups). Signed-URL upload/download and bucket CORS have never run against real Cloud Storage. `/material-planning?projectId=<project you cannot see>` shows the generic error page instead of "not found" (no data is disclosed; cosmetic).

## Pre-production hardening status (2026-12-05)

| Control | State |
|---|---|
| Runtime identity | `watcon-runtime@…`: `datastore.user`, `firebaseauth.admin` (project), `storage.objectAdmin` (this bucket only), self `serviceAccountTokenCreator` (V4 signing via IAM, no key). Verified denied: project IAM read. No Owner/Editor |
| Impersonation | `ai@watcon.net` may impersonate it (keyless local/admin use) |
| Bucket | public access prevention **enforced**, uniform bucket-level access **on**, soft-delete 7 d (default; raise to 30 d by approval — adds storage cost), versioning off (approval), CORS localhost only |
| Firestore | deletion protection **on**; PITR/backups pending approval; rules deny all clients (compile verified) |
| Auth | email+password only, anonymous off, MFA off, authorized domains `localhost`, `*.firebaseapp.com`, `*.web.app` (Preview origin to add after first deploy); no users |
| Keys | existing `firebase-adminsdk-fbsvc` key kept at `..\FirebaseSecrets\watcon-admin.json`, never in repo/Vercel; delete it from IAM once `watcon-runtime` credential is in place |
| Web API key | API targets restricted to Identity Toolkit + Secure Token (done via CLI, login still verified). HTTP-referrer restriction pending the Preview origin (`gcloud services api-keys update 7b1302d8-8d82-4b39-b4ce-7a8a660524cc --allowed-referrers=...`) |
| Vercel | Production env untouched; Firebase vars go to Preview only (script prepared); `.env.local` holds only `VERCEL_OIDC_TOKEN` (git-ignored) |

## Keyless runtime & Preview (Batch 8, 2026-12-05)

- **Trust chain:** Vercel OIDC token (issuer `https://oidc.vercel.com/photos-5207`, audience `https://vercel.com/photos-5207`) → WIF provider `vercel-oidc` with attribute condition `owner_id == team_… && project_id == prj_… && environment == 'preview'` → exactly one principal (`subject owner:photos-5207:project:watcon-app:environment:preview`) holds `workloadIdentityUser` **and** `serviceAccountTokenCreator` on `watcon-runtime`. Other Vercel projects, teams and the Production environment cannot federate. **Production go-live requires a deliberate second binding + condition change (not done).**
- `watcon-runtime` roles unchanged (datastore.user, firebaseauth.admin, bucket objectAdmin, self token creator). No key exists for it. The `firebase-adminsdk` key is local only and should be deleted from IAM after go-live checks.
- Web API key: API targets Identity Toolkit + Secure Token; HTTP referrers `https://watcon-erp-preview.vercel.app/*`, `http://localhost:3000/*`, `https://watcon-app-8779f.firebaseapp.com/*`. Server-side REST calls send `Referer: APP_URL`. The client app uses only `firebase/auth` (no other Firebase API).
- Auth: public sign-up **disabled** (`disabledUserSignup`; Admin SDK unaffected); authorized domains `localhost`, `*.firebaseapp.com`, `*.web.app`, `watcon-erp-preview.vercel.app`.
- Storage: PAP enforced, UBLA on, CORS = Preview alias + localhost, soft-delete 7 d (unchanged, per owner).
- Cloud Functions: run as the default compute service account (Editor) — they hold only `JOB_SECRET` / `PROTECTION_BYPASS` and call HTTPS; a dedicated minimal account is a go-live hardening item. Secrets in Secret Manager; Vercel `JOB_SECRET` is sensitive; nothing printed or committed.
- Vercel Deployment Protection: all Preview URLs and the alias require Vercel login or the automation bypass (kept in `..\FirebaseSecrets\vercel-bypass.txt`; rotate when testing ends; it is also embedded as a Function secret `PROTECTION_BYPASS`).
- Test-only opt-in `FIREBASE_CLOUD_TEST_CONFIRM=watcon-app-8779f` lets Vitest talk to the real project (`tests/firebase-cloud`); it never wipes data and is not set anywhere in Vercel.
- Test credentials: temporary Super Admin `cloudtest` (random password in `..\FirebaseSecrets`). **Delete it before onboarding employees.**
