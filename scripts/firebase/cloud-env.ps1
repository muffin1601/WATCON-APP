# Dot-source:  . .\scripts\firebase\cloud-env.ps1   — sets process-only env for REAL-cloud test runs (nothing persisted, nothing printed).
$S = "C:\Users\Admin\Desktop\Sana\FirebaseSecrets"
$env:GOOGLE_APPLICATION_CREDENTIALS = "$S\watcon-admin.json"        # local-only owner key; the deployed app is keyless
$env:FIREBASE_CLOUD_TEST_CONFIRM = "watcon-app-8779f"; $env:FIREBASE_PROJECT_ID = "watcon-app-8779f"
$env:FIREBASE_STORAGE_BUCKET = "watcon-app-8779f.firebasestorage.app"
$env:NEXT_PUBLIC_FIREBASE_API_KEY = ((Get-Content .env | ? { $_ -match '^NEXT_PUBLIC_FIREBASE_API_KEY=' }) -split '=',2)[1].Trim().Trim('"')
$env:NEXT_PUBLIC_FIREBASE_PROJECT_ID = "watcon-app-8779f"; $env:NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN = "watcon-app-8779f.firebaseapp.com"
$env:NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET = "watcon-app-8779f.firebasestorage.app"; $env:NEXT_PUBLIC_FIREBASE_APP_ID = "1:345715114735:web:91a6378e0d4ae90e8f911a"; $env:NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID = "345715114735"
$env:CLOUDTEST_PASSWORD = ((Get-Content "$S\cloudtest-superadmin.txt" | ? { $_ -match '^password=' }) -replace '^password=','')
$env:APP_URL = "https://watcon-erp-preview.vercel.app"
