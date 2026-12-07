import { z } from "zod";

export const overviewQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  filter: z.enum(["all", "reorder", "in-stock"]).catch("all").default("all"),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(10).max(200).catch(50).default(50),
});
