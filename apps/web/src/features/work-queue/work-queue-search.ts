import { workQueueLayout, workQueueList } from "@cubby/schemas/work-queue";
import type { z } from "zod";

import { relationListSearch } from "~/ui/data-table/relation-list-search";

/** `/work/queue` URL state: the list's declared filters plus its layout. */
export const workQueueSearch = relationListSearch(workQueueList).extend({
  layout: workQueueLayout.optional().catch(undefined),
});
export type WorkQueueSearch = z.output<typeof workQueueSearch>;
