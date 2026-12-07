import { z } from "zod";
import { optionalText } from "@/lib/validations/common";

/** Letterhead & document settings printed on every PDF (stored on the org settings document). */

const MAX_IMAGE_BYTES = 256 * 1024;
const image = (label: string) =>
  z
    .string()
    .optional()
    .nullable()
    .refine((v) => !v || /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(v), `${label} must be a PNG or JPEG image.`)
    .refine((v) => !v || Math.floor((v.length - v.indexOf(",") - 1) * 0.75) <= MAX_IMAGE_BYTES, `${label} must be 256 KB or smaller.`)
    .transform((v) => (v ? v : null));

export const brandingSchema = z.object({
  website: optionalText("Website", 120),
  officeAddress: optionalText("Office address", 500),
  bankName: optionalText("Bank name", 120),
  bankAccountName: optionalText("Account name", 160),
  bankAccountNo: z.string().trim().max(30).regex(/^[0-9A-Za-z-]*$/, "Digits / letters only.").optional().nullable().transform((v) => (v ? v : null)),
  bankIfsc: z.string().trim().toUpperCase().optional().nullable().transform((v) => (v ? v : null)).refine((v) => v === null || /^[A-Z]{4}0[A-Z0-9]{6}$/.test(v), "IFSC format is AAAA0XXXXXX."),
  bankBranch: optionalText("Branch", 160),
  signatoryName: optionalText("Signatory name", 120),
  signatoryDesignation: optionalText("Designation", 120),
  signatureDataUrl: image("Signature"),
  stampDataUrl: image("Stamp"),
  documentFooter: optionalText("Footer text", 200),
});

