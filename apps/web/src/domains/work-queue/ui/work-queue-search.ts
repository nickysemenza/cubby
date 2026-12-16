import { z } from "zod";

/** Pipelines views: the pulse and schedule, and open background queue. */
const pipelinesViewSchema = z.enum(["overview", "queue"]);
export type PipelinesView = z.infer<typeof pipelinesViewSchema>;

/** `/system/pipelines` URL state. */
export const workQueueSearch = z.object({
  view: pipelinesViewSchema.optional().catch(undefined),
});
export type WorkQueueSearch = z.output<typeof workQueueSearch>;
