import { z } from "zod";

/** Pipelines views: the pulse and schedule, open background queue and system map. */
const pipelinesViewSchema = z.enum(["overview", "queue", "map"]);
export type PipelinesView = z.infer<typeof pipelinesViewSchema>;

/** `/system/pipelines` URL state. */
export const workQueueSearch = z.object({
  view: pipelinesViewSchema.optional().catch(undefined),
  /** Deep-linked Impact Ledger item key on the overview tab. */
  focus: z.string().max(200).optional().catch(undefined),
});
export type WorkQueueSearch = z.output<typeof workQueueSearch>;
