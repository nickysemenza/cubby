import { z } from "zod";

export const infraViewSchema = z.enum([
  "execution",
  "database",
  "decisions",
  "usage",
  "fetches",
]);
export type InfraView = z.infer<typeof infraViewSchema>;

export const infraSearchSchema = z.object({
  view: infraViewSchema.optional().catch(undefined),
  decision: z.string().max(200).optional().catch(undefined),
});
