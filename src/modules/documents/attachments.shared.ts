import { z } from "zod";
import { ATTACHMENT_CATEGORIES } from "./categories";

/** Upload metadata (shared by the upload action and the attachment service). */
export const metaSchema = z.object({
  entityType: z.string().min(1).max(40),
  entityId: z.string().uuid(),
  category: z.enum(ATTACHMENT_CATEGORIES),
  description: z.string().trim().max(500).optional().nullable().transform((v) => (v ? v : null)),
  replacesId: z.string().uuid().optional().nullable().or(z.literal("")).transform((v) => (v ? v : null)),
  latitude: z.coerce.number().min(-90).max(90).optional().nullable().catch(null),
  longitude: z.coerce.number().min(-180).max(180).optional().nullable().catch(null),
  accuracyM: z.coerce.number().int().min(0).max(100000).optional().nullable().catch(null),
  capturedAt: z.string().datetime().optional().nullable().catch(null),
});
