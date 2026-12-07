// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of service.
// Runtime constants that lived in the old file (must exist in service.shared.ts): GENERIC_LOGIN_ERROR
import type { RoleKey } from "@/lib/permissions/definitions";
export type SessionUser = {
    id: string;
    sessionId: string;
    organizationId: string;
    fullName: string;
    email: string;
    username: string;
    employeeCode: string;
    role: RoleKey;
    permissions: string[];
    mustChangePassword: boolean;
};
export type RequestContext = {
    ip?: string | null;
    userAgent?: string | null;
};

export interface Api {
  sessionCookieMaxAgeSeconds(): number;
  login(input: {
    identifier: string;
    password: string;
}, ctx?: RequestContext): Promise<{
    token: string;
    user: {
        id: string;
        mustChangePassword: boolean;
    };
}>;
  validateSessionToken(token: string): Promise<SessionUser | null>;
  logout(token: string): Promise<void>;
  revokeAllSessions(userId: string, exceptSessionId?: string): Promise<void>;
  resetLinkFor(token: string): string;
  requestPasswordReset(email: string, ctx?: RequestContext): Promise<void>;
  createAdminResetLink(userId: string): Promise<string>;
  resetPassword(token: string, newPassword: string): Promise<void>;
  changePassword(user: Pick<SessionUser, "id" | "sessionId" | "organizationId">, currentPassword: string, newPassword: string): Promise<string | null>;
}
