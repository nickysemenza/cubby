import { z } from "zod";

export const infraViewSchema = z.enum([
  "execution",
  "decisions",
  "usage",
  "database",
  "diagnostics",
]);

export const infraSearchSchema = z.object({
  view: infraViewSchema.optional().catch(undefined),
  decision: z.string().max(200).optional().catch(undefined),
});
