import { NextResponse, type NextRequest } from "next/server";
import { errorResponse, guardUpload } from "@/lib/upload-guard";
import { completeUpload } from "@/modules/documents/attachments";

/**
 * POST /api/attachments/uploads/:session/complete — step 3: the server validates the stored object
 * (exists, announced size, real type from the bytes, SHA-256) and only then creates the attachment.
 * Safe to retry: a completed session returns the same attachment.
 */
export async function POST(request: NextRequest, ctx: { params: Promise<{ sessionId: string }> }) {
  const g = await guardUpload(request);
  if ("response" in g) return g.response;
  const { sessionId } = await ctx.params;
  try {
    return NextResponse.json({ ok: true, data: await completeUpload(g.user, sessionId) });
  } catch (e) {
    return errorResponse(e);
  }
}
