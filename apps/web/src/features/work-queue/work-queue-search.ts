import {
  workQueueInput,
  workQueueLayout,
  workQueueList,
} from "@cubby/schemas/work-queue";
import type { ParsedLocation } from "@tanstack/react-router";
import { z } from "zod";

import { relationListSearch } from "~/ui/data-table/relation-list-search";

/** `/work/queue` URL state: the list's declared filters plus its layout. */
export const workQueueSearch = relationListSearch(workQueueList).extend({
  layout: workQueueLayout.optional().catch(undefined),
});
export type WorkQueueSearch = z.output<typeof workQueueSearch>;

type QueueFilters = Partial<z.output<typeof workQueueInput>>;

/**
 * Work tabs that fix one queue preset. Each owns its path; the URL key the
 * preset replaces never appears in its search, and the queue hides its views.
 */
export const WORK_QUEUE_PRESETS = {
  agent: {
    to: "/work/agent-backlog",
    title: "Agent backlog",
    key: "view",
    filters: { view: "agent" },
  },
  research: {
    to: "/work/missing-facts",
    title: "Missing facts",
    key: "family",
    filters: { family: ["research"] },
  },
} satisfies Record<
  string,
  {
    to: `/work/${string}`;
    title: string;
    key: keyof WorkQueueSearch;
    filters: QueueFilters;
  }
>;
export type WorkQueuePreset = keyof typeof WORK_QUEUE_PRESETS;

/** A preset tab's search: the queue's, without the key its preset fixes. */
export const agentBacklogSearch = workQueueSearch.omit({ view: true });
export const missingFactsSearch = workQueueSearch.omit({
  family: true,
  familyExclude: true,
});

/**
 * The preset tab a queue search names. Agent wins when both match, so one
 * bookmark always lands on one tab.
 */
const presetOf = (
  search: Pick<WorkQueueSearch, "view" | "family">,
): WorkQueuePreset | undefined =>
  search.view === "agent"
    ? "agent"
    : search.family === "research"
      ? "research"
      : undefined;

/**
 * Where a queue URL belongs: its preset tab without the preset key, or the
 * plain queue. Other params and the fragment ride along unchanged.
 */
export const workQueueHref = (
  search: Pick<WorkQueueSearch, "view" | "family">,
  location: Pick<ParsedLocation, "searchStr" | "hash">,
): string => {
  const preset = presetOf(search);
  const params = new URLSearchParams(location.searchStr);
  if (preset) params.delete(WORK_QUEUE_PRESETS[preset].key);
  const query = params.toString();
  const hash = location.hash.replace(/^#/u, "");
  return `${preset ? WORK_QUEUE_PRESETS[preset].to : "/work/queue"}${query ? `?${query}` : ""}${hash ? `#${hash}` : ""}`;
};

/** Whether a queue search must move to a preset tab. */
export const hasWorkQueuePreset = (
  search: Pick<WorkQueueSearch, "view" | "family">,
): boolean => presetOf(search) !== undefined;
