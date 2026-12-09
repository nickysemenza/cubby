import { z } from "zod";

/** Pipelines' panes: the pulse and schedule, and open background work. */
const pipelinesPane = z.enum(["overview", "background"]);
export type PipelinesPane = z.infer<typeof pipelinesPane>;

/** `/system/pipelines` URL state: the pane. */
export const workQueueSearch = z.object({
  pane: pipelinesPane.optional().catch(undefined),
});
export type WorkQueueSearch = z.output<typeof workQueueSearch>;
