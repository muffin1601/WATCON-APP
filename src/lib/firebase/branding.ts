import "server-only";
import { createHash } from "node:crypto";
import { adminBucket } from "./admin";
import { brandingObjectPath } from "./paths";

/**
 * Company logo, receiver signature and company stamp live in Cloud Storage, not inside Firestore documents.
 *
 * Before: the image was a base64 string inside `orgs/{org}` (logo) and `orgs/{org}/settings/org` (signature,
 * stamp). Every read of those documents — the app shell, every PDF, the settings screen — carried up to
 * ~340 KB of base64 per image and put the documents close to Firestore's 1 MiB limit.
 * Now the document holds a small reference `{path, mimeType, sizeBytes, sha256}`; the bytes are
 * content-addressed objects (`orgs/{org}/branding/{kind}-{sha}`, never overwritten: a new image is a new
 * object and the previous one stays for the audit trail).
 *
 * Browsers load images from `/api/branding/{kind}?v={sha}` (signed-in users only, cached privately by
 * the browser because the URL changes with the content). PDFs embed the bytes as a data URL, resolved
 * server-side through a small in-process cache keyed by SHA-256 (content never changes per key).
 */
export type BrandKind = "logo" | "signature" | "stamp";
export type BrandRef = { path: string; mimeType: "image/png" | "image/jpeg"; sizeBytes: number; sha256: string };

export const BRAND_URL_PREFIX = "/api/branding/";
export const MAX_BRAND_BYTES = 256 * 1024;

const DATA_URL = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/;

export class BrandImageError extends Error {}

export const isBrandUrl = (v: unknown): v is string => typeof v === "string" && v.startsWith(BRAND_URL_PREFIX);

export const brandUrl = (kind: BrandKind, ref: Pick<BrandRef, "sha256">): string => `${BRAND_URL_PREFIX}${kind}?v=${ref.sha256.slice(0, 16)}`;

/** Decodes and validates a browser data URL: real PNG / JPEG bytes (sniffed), ≤ 256 KB. */
export function decodeBrandDataUrl(dataUrl: string): { bytes: Buffer; mimeType: BrandRef["mimeType"] } {
  const m = DATA_URL.exec(dataUrl);
  if (!m) throw new BrandImageError("Image must be a PNG or JPEG.");
  const bytes = Buffer.from(m[2]!, "base64");
  if (bytes.length === 0 || bytes.length > MAX_BRAND_BYTES) throw new BrandImageError("Image must be 256 KB or smaller.");
  const png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!png && !jpeg) throw new BrandImageError("The file is not a valid PNG or JPEG image.");
  return { bytes, mimeType: png ? "image/png" : "image/jpeg" };
}

/** Stores the image (idempotent: the same bytes always land on the same object) and returns its reference. */
export async function storeBrandImage(orgId: string, kind: BrandKind, dataUrl: string): Promise<BrandRef> {
  const { bytes, mimeType } = decodeBrandDataUrl(dataUrl);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const path = brandingObjectPath(orgId, kind, sha256);
  await adminBucket()
    .file(path)
    .save(bytes, { resumable: false, contentType: mimeType, preconditionOpts: { ifGenerationMatch: 0 }, metadata: { cacheControl: "private, max-age=0, no-store", metadata: { orgId, kind, sha256 } } })
    .catch((e: { code?: number }) => {
      // 412 = this exact image is already stored (content-addressed) — fine.
      if (e?.code !== 412) throw e;
    });
  return { path, mimeType, sizeBytes: bytes.length, sha256 };
}

const memo = new Map<string, { bytes: Buffer; mimeType: string }>();

/** Bytes of a stored brand image, integrity-checked and cached per process (immutable by hash). */
export async function readBrandImage(ref: BrandRef): Promise<{ bytes: Buffer; mimeType: string }> {
  const hit = memo.get(ref.sha256);
  if (hit) return hit;
  const [bytes] = await adminBucket().file(ref.path).download();
  if (createHash("sha256").update(bytes).digest("hex") !== ref.sha256) throw new BrandImageError("Stored image failed its integrity check.");
  if (memo.size > 24) memo.clear();
  const v = { bytes, mimeType: ref.mimeType };
  memo.set(ref.sha256, v);
  return v;
}

export async function brandDataUrl(ref: BrandRef | null | undefined): Promise<string | null> {
  if (!ref) return null;
  try {
    const { bytes, mimeType } = await readBrandImage(ref);
    return `data:${mimeType};base64,${bytes.toString("base64")}`;
  } catch (e) {
    console.error("[branding] could not load image", e instanceof Error ? e.message : e);
    return null;
  }
}

/** Reads a reference stored on a Firestore document; tolerates absent / malformed values. */
export function brandRefOf(v: unknown): BrandRef | null {
  const r = v as Partial<BrandRef> | null | undefined;
  return r && typeof r.path === "string" && typeof r.sha256 === "string" && (r.mimeType === "image/png" || r.mimeType === "image/jpeg") && typeof r.sizeBytes === "number" ? { path: r.path, mimeType: r.mimeType, sizeBytes: r.sizeBytes, sha256: r.sha256 } : null;
}
