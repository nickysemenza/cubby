import {
  workCauseOrder,
  workQueueLayout,
  workQueueList,
} from "@cubby/schemas/work-queue";
import { z } from "zod";

import { urlStringParam } from "~/lib/search-params";
import { relationListSearch } from "~/ui/data-ink/table/relation-list-search";

/** Pipelines' panes: the pulse and schedule, fair-share scheduler, open background work, and the live queue. */
const pipelinesPane = z.enum(["overview", "scheduler", "background", "queue"]);
export type PipelinesPane = z.infer<typeof pipelinesPane>;

/** `/system/pipelines` URL state: the pane, and the queue's declared filters and layout. */
export const workQueueSearch = relationListSearch(workQueueList)
  .omit({ sort: true, group: true, page: true })
  .extend({
    pane: pipelinesPane.optional().catch(undefined),
    layout: workQueueLayout.optional().catch(undefined),
    cause: urlStringParam,
    order: workCauseOrder.optional().catch(undefined),
  });
export type WorkQueueSearch = z.output<typeof workQueueSearch>;
