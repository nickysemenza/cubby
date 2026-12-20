import { z } from "zod";

/** The summary window the Usage tab opens with; the route loader starts it. */
export const AI_USAGE_DEFAULT_DAYS = 7;

export const infraViewSchema = z.enum([
  "execution",
  "database",
  "decisions",
  "models",
  "usage",
  "fetches",
]);
export type InfraView = z.infer<typeof infraViewSchema>;

export const infraSearchSchema = z.object({
  view: infraViewSchema.optional().catch(undefined),
  decision: z.string().max(200).optional().catch(undefined),
  /** Deep-linked database route+workload key (`route::workload`) on the Database tab. */
  op: z.string().max(240).optional().catch(undefined),
});
