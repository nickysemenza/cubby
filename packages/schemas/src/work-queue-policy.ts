import { entitySummary } from "./generated/entity-summary.gen";
import { dataCheck, type DataCheck } from "./generated/data-quality-checks.gen";
import { workQueueGapViews, type WorkQueueRow } from "./work-queue";

export const RESEARCH_EVIDENCE_ACTOR = "source:record evidence";

export const MEMBER_RESEARCH_WAIT = "Left for a member research session";

export const memberCanWork = (row: Pick<WorkQueueRow, "executor" | "reason">) =>
  row.executor === "agent" ||
  (row.executor === "external" && row.reason === MEMBER_RESEARCH_WAIT);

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

export const researchChecks = new Set(
  workQueueGapViews
    .filter((view) => view.family === "research")
    .flatMap(workQueueGapChecks),
);
