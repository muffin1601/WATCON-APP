import { NextResponse, type NextRequest } from "next/server";
import { getSessionUser } from "@/lib/auth/session";

/**
 * GET /api/branding/{logo|signature|stamp}?v={hash} — the company's letterhead images (Firebase backend).
 * Signed-in users only (never a public URL). The `v` parameter is the image's content hash, so a matching
 * request can be cached by the browser for a day (`private`: shared proxies must not keep it).
 */
export async function GET(request: NextRequest, ctx: { params: Promise<{ kind: string }> }) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  const { kind } = await ctx.params;
  if (!["logo", "signature", "stamp"].includes(kind)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const { brandRefOf, readBrandImage } = await import("@/lib/firebase/branding");
  const { orgRef, ref } = await import("@/lib/firebase/store");
  const { COL } = await import("@/lib/firebase/paths");
  const snap = kind === "logo" ? await orgRef(user.organizationId).get() : await ref(user.organizationId, COL.settings, "org").get();
  const image = brandRefOf(snap.get(kind === "logo" ? "logoRef" : `${kind}Ref`));
  if (!image) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const { bytes, mimeType } = await readBrandImage(image);
  const current = request.nextUrl.searchParams.get("v") === image.sha256.slice(0, 16);
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      "Content-Type": mimeType,
      "Content-Length": String(bytes.length),
      ETag: `"${image.sha256}"`,
      "Cache-Control": current ? "private, max-age=86400, immutable" : "private, no-cache",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self'",
    },
  });
}
