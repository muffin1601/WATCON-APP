import { NextResponse, type NextRequest } from "next/server";
import { errorResponse, guardUpload } from "@/lib/upload-guard";
import { abandonUpload, receiveUpload } from "@/modules/documents/attachments";

const PROXY_LIMIT = 4 * 1024 * 1024;

/**
 * PUT /api/attachments/uploads/:session — proxy mode only (no signed URLs, e.g. emulators): the raw file body.
 * Bytes go straight to the session's private object; nothing is trusted until the `complete` step validates them.
 */
export async function PUT(request: NextRequest, ctx: { params: Promise<{ sessionId: string }> }) {
  const g = await guardUpload(request);
  if ("response" in g) return g.response;
  const { sessionId } = await ctx.params;
  if (Number(request.headers.get("content-length") ?? 0) > PROXY_LIMIT) return NextResponse.json({ ok: false, error: "File too large for this upload route." }, { status: 413 });
  try {
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length > PROXY_LIMIT) return NextResponse.json({ ok: false, error: "File too large for this upload route." }, { status: 413 });
    await receiveUpload(g.user, sessionId, bytes);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}

/** DELETE /api/attachments/uploads/:session — the browser gave up: drop the partial object, reject the session. */
export async function DELETE(request: NextRequest, ctx: { params: Promise<{ sessionId: string }> }) {
  const g = await guardUpload(request);
  if ("response" in g) return g.response;
  const { sessionId } = await ctx.params;
  try {
    await abandonUpload(g.user, sessionId);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
