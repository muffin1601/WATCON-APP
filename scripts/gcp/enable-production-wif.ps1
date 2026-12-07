<#
 PREPARED, NOT RUN — go-live step. Lets ONLY the Production environment of photos-5207/watcon-app federate into `watcon-runtime`.
   powershell -File scripts/gcp/enable-production-wif.ps1 -WhatIf     # prints what it would do
   powershell -File scripts/gcp/enable-production-wif.ps1             # applies (owner approval required)
 Design: a SEPARATE provider (`vercel-oidc-prod`) whose attribute condition pins team id + project id + environment=='production',
 and ONE principal binding for the exact production subject. The Preview provider/bindings are not touched, and nothing is widened:
 other Vercel teams/projects/environments (including Preview deployments of other projects) still cannot federate.
#>
param([switch]$WhatIf)
$ErrorActionPreference = "Stop"
$P = "watcon-app-8779f"; $N = "345715114735"; $SA = "watcon-runtime@$P.iam.gserviceaccount.com"
$cond = "assertion.owner_id=='team_nacGndg4fJX9nnnKKn0YpjkF' && assertion.project_id=='prj_GAQkoFLItctPokVSoBh1uzDDayVX' && assertion.environment=='production'"
$subject = "principal://iam.googleapis.com/projects/$N/locations/global/workloadIdentityPools/vercel/subject/owner:photos-5207:project:watcon-app:environment:production"
$steps = @(
  { gcloud iam workload-identity-pools providers create-oidc vercel-oidc-prod --project $P --location global --workload-identity-pool vercel --issuer-uri "https://oidc.vercel.com/photos-5207" --allowed-audiences "https://vercel.com/photos-5207" --attribute-mapping "google.subject=assertion.sub,attribute.project_id=assertion.project_id,attribute.environment=assertion.environment" --attribute-condition $cond },
  { gcloud iam service-accounts add-iam-policy-binding $SA --project $P --role roles/iam.workloadIdentityUser --member $subject },
  { gcloud iam service-accounts add-iam-policy-binding $SA --project $P --role roles/iam.serviceAccountTokenCreator --member $subject }
)
foreach ($s in $steps) { if ($WhatIf) { "would run: $($s.ToString().Trim().Substring(0,110))..." } else { & $s } }
"Then (Production env vars, owner approval): GCP_WIF_AUDIENCE=//iam.googleapis.com/projects/$N/locations/global/workloadIdentityPools/vercel/providers/vercel-oidc-prod, GCP_SERVICE_ACCOUNT_EMAIL=$SA, FIREBASE_*."
"Also at go-live: npm run cloudtest:marker (GO_LIVE_CONFIRM=$P ... go-live), remove CORS/Auth-domain/API-key-referrer entries for the preview alias, add the production origin."
