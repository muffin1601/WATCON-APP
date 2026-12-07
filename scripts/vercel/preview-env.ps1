<#
 Sets the Firebase variables for Vercel *Preview* only (never Production). KEYLESS: no private key is uploaded.
   powershell -File scripts/vercel/preview-env.ps1 -WhatIf     # list only
   powershell -File scripts/vercel/preview-env.ps1             # apply
 JOB_SECRET is generated once and kept in ..\FirebaseSecrets\job-secret.txt (outside the repo) so Cloud Functions can use the same value.
#>
param([switch]$WhatIf)
$ErrorActionPreference = "Continue"
$P = "watcon-app-8779f"; $N = "345715114735"
$vars = [ordered]@{
  MAIL_TRANSPORT = "console"
  FIREBASE_PROJECT_ID = $P
  FIREBASE_STORAGE_BUCKET = "$P.firebasestorage.app"
  FIREBASE_REGION = "asia-south1"
  GCP_WIF_AUDIENCE = "//iam.googleapis.com/projects/$N/locations/global/workloadIdentityPools/vercel/providers/vercel-oidc"
  GCP_SERVICE_ACCOUNT_EMAIL = "watcon-runtime@$P.iam.gserviceaccount.com"
  NEXT_PUBLIC_FIREBASE_PROJECT_ID = $P
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET = "$P.firebasestorage.app"
  NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN = "$P.firebaseapp.com"
  NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID = $N
  NEXT_PUBLIC_FIREBASE_APP_ID = "1:${N}:web:91a6378e0d4ae90e8f911a"
}
$vars["NEXT_PUBLIC_FIREBASE_API_KEY"] = ((Get-Content .env | ? { $_ -match '^NEXT_PUBLIC_FIREBASE_API_KEY=' }) -split '=',2)[1].Trim().Trim('"')
$sf = "C:\Users\Admin\Desktop\Sana\FirebaseSecrets\job-secret.txt"
if (-not (Test-Path $sf)) { (-join ((48..57)+(97..122) | Get-Random -Count 48 | % { [char]$_ })) | Set-Content $sf -NoNewline -Encoding ascii }
foreach ($k in $vars.Keys) {
  if ($WhatIf) { "would set $k (preview)"; continue }
  vercel env add $k preview --value $vars[$k] --force --yes 2>&1 | Out-Null; "set $k (preview) exit=$LASTEXITCODE"
}
if ($WhatIf) { "would set JOB_SECRET (preview, sensitive)" } else { vercel env add JOB_SECRET preview --value (Get-Content $sf -Raw) --sensitive --force --yes 2>&1 | Out-Null; "set JOB_SECRET (preview, sensitive) exit=$LASTEXITCODE" }
"Production environment untouched."
