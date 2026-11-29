import {
  workQueueLayout,
  workQueueList,
  type WorkQueueView,
} from "@cubby/schemas/work-queue";
import type { ParsedLocation } from "@tanstack/react-router";
import type { z } from "zod";

import { relationListSearch } from "~/ui/data-table/relation-list-search";

/** `/work/queue` URL state: the list's declared filters plus its layout. */
export const workQueueSearch = relationListSearch(workQueueList).extend({
  layout: workQueueLayout.optional().catch(undefined),
});
export type WorkQueueSearch = z.output<typeof workQueueSearch>;

/** A moved path that fixed one queue view: its location with that view set. */
export const withQueueView = (
  location: Pick<ParsedLocation, "searchStr" | "hash">,
  view: WorkQueueView,
): Pick<ParsedLocation, "searchStr" | "hash"> => {
  const params = new URLSearchParams(location.searchStr);
  params.set("view", view);
  return { searchStr: `?${params.toString()}`, hash: location.hash };
};
