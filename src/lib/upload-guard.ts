import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { AppError, toActionError } from "@/lib/errors";
import { isUploadOriginAllowed } from "@/lib/upload-origin";
import type { Actor } from "@/lib/permissions/definitions";

/**
 * Shared checks for the upload routes. Route handlers don't get Server Actions' built-in origin check:
 * cross-site posts are rejected here even though the session cookie is SameSite=Lax.
 */
export async function guardUpload(request: NextRequest): Promise<{ user: Actor & { id: string } } | { response: NextResponse }> {
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (!isUploadOriginAllowed(request.headers.get("origin"), host)) return { response: NextResponse.json({ ok: false, error: "Cross-origin upload rejected." }, { status: 403 }) };
  const user = await getSessionUser();
  if (!user) return { response: NextResponse.json({ ok: false, error: "Please sign in again." }, { status: 401 }) };
  if (user.mustChangePassword) return { response: NextResponse.json({ ok: false, error: "Password change required." }, { status: 403 }) };
  return { user };
}

export function errorResponse(e: unknown): NextResponse {
  const err = toActionError(e);
  return NextResponse.json(err, { status: e instanceof AppError ? e.status : 500 });
}
