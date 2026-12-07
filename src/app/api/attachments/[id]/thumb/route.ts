import { NextResponse, type NextRequest } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { AppError } from "@/lib/errors";
import { readThumbnail } from "@/modules/documents/attachments";

/**
 * GET /api/attachments/:id/thumb — small WebP preview of an image attachment (Firebase backend).
 * Same access rule as the file itself (unauthorised ids → 404). Files are immutable per id, so the browser
 * may keep the preview for a day (`private`: never stored by shared proxies / CDNs).
 */
export async function GET(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  if (user.mustChangePassword) return NextResponse.json({ error: "Password change required" }, { status: 403 });
  const { id } = await ctx.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  try {
    const { bytes, sha256 } = await readThumbnail(user, id);
    const etag = `"${sha256.slice(0, 32)}"`;
    const headers = { ETag: etag, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" };
    if (request.headers.get("if-none-match") === etag) return new NextResponse(null, { status: 304, headers });
    return new NextResponse(new Uint8Array(bytes), { headers: { ...headers, "Content-Type": "image/webp", "Content-Length": String(bytes.length), "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self'" } });
  } catch (e) {
    if (e instanceof AppError) return NextResponse.json({ error: e.status === 403 ? "Not found" : e.message }, { status: e.status === 403 ? 404 : e.status });
    console.error("[attachment-thumb]", e);
    return NextResponse.json({ error: "Could not read the preview." }, { status: 500 });
  }
}
