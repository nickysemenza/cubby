import { entitySummary } from "./generated/entity-summary.gen";
import { dataCheck, type DataCheck } from "./generated/data-quality-checks.gen";
import { workQueueGapViews } from "./work-queue";

export const MEMBER_RESEARCH_WAIT = "Left for a member research session";

/** The checks a gap view's rows can carry: its declared `dataGaps` filter. */
export const workQueueGapChecks = (
  gapView: (typeof workQueueGapViews)[number],
): DataCheck[] =>
  (
    entitySummary[gapView.entity].list.savedViews.find(
      (view) => view.id === gapView.view,
    )?.filters ?? []
  )
    .flatMap((filter) => (filter.id === "dataGaps" ? [filter.value] : []))
    .flat()
    .flatMap((value) => dataCheck.safeParse(value).data ?? []);
