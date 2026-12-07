import { env } from "@/lib/env";

export const GENERIC_LOGIN_ERROR = "Invalid email/username or password.";

export function resetLinkFor(token: string): string {
  return `${env().APP_URL.replace(/\/$/, "")}/reset-password?token=${encodeURIComponent(token)}`;
}
