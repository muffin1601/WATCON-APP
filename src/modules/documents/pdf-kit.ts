import "server-only";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PdfOrg } from "@/components/documents/pdf/types";
import { stateName } from "@/lib/gst";
import { getBranding } from "@/modules/settings/branding";

/** Letterhead loader for PDF builders. Formatting helpers live in ./pdf-format (re-exported). */

export * from "./pdf-format";

// ─────────────────────────── Letterhead ───────────────────────────

let defaultLogo: Promise<string | null> | null = null;
/** The official WATCON logo (public/logo1.png, dark wordmark for white paper). */
function standardLogo() {
  defaultLogo ??= readFile(path.join(process.cwd(), "public", "logo1.png"))
    .then((b) => `data:image/png;base64,${b.toString("base64")}`)
    .catch(() => null);
  return defaultLogo;
}

/** Organization letterhead fields (Firestore `orgs/{orgId}` doc). */
async function loadOrg(organizationId: string): Promise<{ name: string; legalName: string | null; address: string | null; phone: string | null; email: string | null; logoDataUrl: string | null }> {
  const { orgRef } = await import("@/lib/firebase/store");
  const d = (await orgRef(organizationId).get()).data() ?? {};
  // The logo is a Cloud Storage object: PDFs embed its bytes (cached in-process by hash).
  const { brandDataUrl, brandRefOf } = await import("@/lib/firebase/branding");
  return { name: d.name ?? "", legalName: d.legalName ?? null, address: d.address ?? null, phone: d.phone ?? null, email: d.email ?? null, logoDataUrl: (await brandDataUrl(brandRefOf(d.logoRef))) ?? d.logoDataUrl ?? null };
}

async function settingsFor(organizationId: string) {
  return (await import("@/modules/settings/settings.fs")).commercialSettingsFs(organizationId);
}

/** Signature / stamp as embeddable data URLs. On Firestore they are Storage objects (see lib/firebase/branding). */
async function brandImagesForPdf(organizationId: string, brand: { signatureDataUrl: string | null; stampDataUrl: string | null }) {
  const { brandDataUrl, brandRefOf, isBrandUrl } = await import("@/lib/firebase/branding");
  const { ref } = await import("@/lib/firebase/store");
  const { COL } = await import("@/lib/firebase/paths");
  const s = (await ref(organizationId, COL.settings, "org").get()).data() ?? {};
  const pick = async (url: string | null, refField: string) => (isBrandUrl(url) ? await brandDataUrl(brandRefOf(s[refField])) : url);
  const [signatureDataUrl, stampDataUrl] = await Promise.all([pick(brand.signatureDataUrl, "signatureRef"), pick(brand.stampDataUrl, "stampRef")]);
  return { signatureDataUrl, stampDataUrl };
}

export async function loadPdfOrg(organizationId: string): Promise<PdfOrg> {
  const [org, settings, brand] = await Promise.all([loadOrg(organizationId), settingsFor(organizationId), getBranding(organizationId)]);
  const hasBank = !!(brand.bankName || brand.bankAccountNo);
  const images = await brandImagesForPdf(organizationId, brand);
  return {
    name: org.name,
    legalName: org.legalName,
    address: org.address,
    officeAddress: brand.officeAddress,
    phone: org.phone,
    email: org.email,
    website: brand.website,
    gstin: settings.gstin,
    pan: settings.pan,
    state: settings.stateCode ? `${stateName(settings.stateCode)} (${settings.stateCode})` : null,
    logoDataUrl: org.logoDataUrl ?? (await standardLogo()),
    footer: brand.documentFooter,
    bank: hasBank ? { name: brand.bankName, accountName: brand.bankAccountName, accountNo: brand.bankAccountNo, ifsc: brand.bankIfsc, branch: brand.bankBranch } : null,
    signatory: { name: brand.signatoryName, designation: brand.signatoryDesignation, signatureDataUrl: images.signatureDataUrl, stampDataUrl: images.stampDataUrl },
  };
}

