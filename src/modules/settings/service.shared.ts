import { z } from "zod";
import { optionalText, text } from "@/lib/validations/common";

const MAX_LOGO_BYTES = 256 * 1024;

export const companySchema = z.object({
  name: text("Company name", 120, 2),
  legalName: optionalText("Legal name", 200),
  address: optionalText("Address", 500),
  phone: optionalText("Phone", 30),
  email: z.string().trim().email("Enter a valid email.").max(160).optional().nullable().or(z.literal("")).transform((v) => (v ? v : null)),
  logoDataUrl: z
    .string()
    .optional()
    .nullable()
    .refine((v) => !v || /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(v), "Logo must be a PNG or JPEG image.")
    .refine((v) => !v || Math.floor((v.length - v.indexOf(",") - 1) * 0.75) <= MAX_LOGO_BYTES, "Logo must be 256 KB or smaller.")
    .transform((v) => (v ? v : null)),
});

