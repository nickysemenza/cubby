import {
  workCauseOrder,
  workQueueLayout,
  workQueueList,
} from "@cubby/schemas/work-queue";
import type { z } from "zod";

import { urlStringParam } from "~/lib/search-params";
import { relationListSearch } from "~/ui/data-table/relation-list-search";

/** `/work/queue` URL state: the list's declared filters plus its layout. */
export const workQueueSearch = relationListSearch(workQueueList)
  .omit({ sort: true, group: true, page: true })
  .extend({
    layout: workQueueLayout.optional().catch(undefined),
    cause: urlStringParam,
    order: workCauseOrder.optional().catch(undefined),
  });
export type WorkQueueSearch = z.output<typeof workQueueSearch>;
