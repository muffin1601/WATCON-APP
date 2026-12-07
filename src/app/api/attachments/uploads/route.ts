import { NextResponse, type NextRequest } from "next/server";
import { errorResponse, guardUpload } from "@/lib/upload-guard";
import { startUpload } from "@/modules/documents/attachments";

/**
 * POST /api/attachments/uploads (JSON) — step 1 of a direct upload: authorises the caller for the record,
 * validates the announced file (name, size, type) and returns where to send the bytes.
 */
export async function POST(request: NextRequest) {
  const g = await guardUpload(request);
  if ("response" in g) return g.response;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid upload request." }, { status: 400 });
  }
  try {
    return NextResponse.json({ ok: true, data: await startUpload(g.user, body) });
  } catch (e) {
    return errorResponse(e);
  }
}
