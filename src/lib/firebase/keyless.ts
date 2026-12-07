import "server-only";
import { ExternalAccountClient, GoogleAuth, Impersonated, type AuthClient } from "google-auth-library";
import { getVercelOidcToken } from "@vercel/oidc";

/**
 * Keyless server credentials (no private key anywhere):
 *
 *   Vercel OIDC token (per request, issued to team+project+environment)
 *     → Google STS (Workload Identity Federation pool, provider restricted by team/project/environment)
 *     → impersonate `watcon-runtime@…` (roles/iam.workloadIdentityUser bound to ONE federated subject)
 *     → short-lived access tokens, refreshed automatically by google-auth-library.
 *
 * Enabled when GCP_WIF_AUDIENCE and GCP_SERVICE_ACCOUNT_EMAIL are set (Vercel Preview/Production).
 * Signing (V4 signed URLs) goes through IAM `signBlob` of the same service account — no key needed.
 */
export const KEYLESS_SCOPES = ["https://www.googleapis.com/auth/cloud-platform"];

export function keylessConfigured(): boolean {
  return Boolean(process.env.GCP_WIF_AUDIENCE?.trim() && process.env.GCP_SERVICE_ACCOUNT_EMAIL?.trim());
}

/** Impersonated client on top of any source client (Vercel federation in the app; a user token in tests). */
export function impersonate(source: AuthClient, serviceAccountEmail: string): Impersonated {
  return new Impersonated({ sourceClient: source, targetPrincipal: serviceAccountEmail, delegates: [], targetScopes: KEYLESS_SCOPES, lifetime: 3600 });
}

function vercelFederatedClient(audience: string): AuthClient {
  const client = ExternalAccountClient.fromJSON({
    type: "external_account",
    audience,
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    // Read per exchange from the current request context (Vercel injects it; it is never stored).
    subject_token_supplier: { getSubjectToken: () => getVercelOidcToken() },
  } as never);
  if (!client) throw new Error("Workload Identity Federation client could not be created (check GCP_WIF_AUDIENCE).");
  return client;
}

export function keylessGoogleAuth(projectId: string): GoogleAuth {
  const email = process.env.GCP_SERVICE_ACCOUNT_EMAIL!.trim();
  const imp = impersonate(vercelFederatedClient(process.env.GCP_WIF_AUDIENCE!.trim()), email);
  return googleAuthFor(imp, projectId);
}

export function googleAuthFor(client: Impersonated, projectId: string): GoogleAuth {
  return new GoogleAuth({ authClient: client, projectId, scopes: KEYLESS_SCOPES });
}
