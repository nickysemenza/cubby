import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type { ListGroupSummary } from "@cubby/schemas/pagination";
import {
  workRecordTypeOptions,
  type WorkCauseQueueOutput,
} from "@cubby/schemas/work-queue";
import { useMemo } from "react";

import type { GroupSummaryModel } from "~/entity/entity-list/group-drill-down";
import { EntityPivot } from "~/entity/entity-list/pivot/entity-pivot";
import { WorkActions } from "~/entity/work-queue/work-actions";
import { formatCount } from "~/lib/number-format";
import { IndexedSections } from "~/ui/data-table/indexed-sections";
import { ListLoadingSkeleton } from "~/ui/feedback/loading-skeletons";
import { Button } from "~/ui/primitives/button";
import {
  Visualization,
  visualizationState,
} from "~/ui/visualizations/visualization";

export function WorkQueueSummary({
  data,
  pivot,
  isLoading,
  isTransitioning,
  error,
  onRetry,
  onDrill,
}: {
  data: WorkCauseQueueOutput | undefined;
  pivot: boolean;
  isLoading: boolean;
  isTransitioning: boolean;
  error: unknown;
  onRetry: () => void;
  onDrill: (path: readonly string[]) => void;
}) {
  const current = isTransitioning ? undefined : data;
  const model = useMemo<GroupSummaryModel | undefined>(() => {
    if (!current) return undefined;
    const totalCount = current.causes.reduce(
      (sum, cause) => sum + (cause.count ?? 0),
      0,
    );
    const groups: ListGroupSummary[] = [];
    const counts = new Map<string, number>();
    for (const cause of current.causes) {
      if (cause.count === null) continue;
      groups.push({
        key: JSON.stringify([cause.key]),
        path: [cause.key],
        label: cause.label,
        count: cause.count,
        parentCount: totalCount,
        fraction: null,
        overlapping: false,
      });
      for (const type of cause.types) {
        const key = type.entity ?? FILTER_NONE;
        const path = [cause.key, key];
        groups.push({
          key: JSON.stringify(path),
          path,
          label:
            workRecordTypeOptions.find((option) => option.value === key)
              ?.label ?? "Problem",
          count: type.count,
          parentCount: cause.count,
          fraction: null,
          overlapping: false,
        });
        counts.set(key, (counts.get(key) ?? 0) + type.count);
      }
    }
    return {
      groupBy: [{ key: "reason" }, { key: "recordType" }],
      groups,
      margins: [...counts].map(([key, count]) => ({
        dimensions: [1],
        path: [key],
        count,
      })),
      totalCount,
      drillFilters: (path) =>
        path.map((key, depth) => ({
          id: depth === 0 ? "reason" : "entity",
          value: [key],
        })),
      drill: onDrill,
    };
  }, [current, onDrill]);

  if (pivot)
    return (
      <div className="p-3.5 md:p-4">
        <div className="record-card overflow-hidden p-0!">
          <EntityPivot
            labels={["Cause", "Type"]}
            recordLabel={{ one: "work item", other: "work items" }}
            summary={model}
            isLoading={isLoading}
            isTransitioning={isTransitioning}
            error={error}
            onRetry={onRetry}
            share="count"
            footerLabel="Overlapping total"
            showFooter={current?.totalCount !== undefined}
            onDrill={onDrill}
          />
        </div>
      </div>
    );

  const state = visualizationState({
    data: current,
    isLoading: isLoading || isTransitioning,
    error,
    empty: !current?.causes.length,
    onRetry,
  });
  return (
    <div className="p-3.5 md:p-4">
      {state.status === "loading" ? (
        <ListLoadingSkeleton label="Counting work by cause…" />
      ) : (
        <Visualization
          state={state}
          message={
            current?.partialReason
              ? "Work counts are incomplete."
              : current?.nextCursor
                ? "Load more causes to continue."
                : "No work matches these filters."
          }
        >
          <IndexedSections
            groups={[
              {
                id: "work-by-cause",
                title: "Work by cause",
                sections: [
                  ...(current?.totalCount === undefined
                    ? []
                    : [
                        {
                          id: "work-total",
                          title: "Overlapping total",
                          bare: true,
                          content: (
                            <p className="text-sm">
                              <span className="font-mono tabular-nums">
                                {formatCount(current.totalCount)}
                              </span>{" "}
                              across causes. A record can appear in several
                              causes.
                            </p>
                          ),
                        },
                      ]),
                  ...(current?.causes ?? []).map((cause) => ({
                    id: `work-cause-${cause.key.replaceAll(/[^\w-]/gu, "-")}`,
                    title: cause.label,
                    count: cause.count ?? undefined,
                    headerAction: cause.key.includes("/") ? (
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => onDrill([cause.key])}
                      >
                        Open in Records
                      </Button>
                    ) : undefined,
                    content:
                      cause.count === null ? (
                        <p className="text-sm text-muted-foreground">
                          {cause.partialReason === "incomplete_sources"
                            ? "Count waiting for inputs."
                            : "Count unavailable within the read budget."}
                        </p>
                      ) : (
                        <WorkActions
                          actions={cause.actions}
                          target={{
                            scope: "group",
                            reason: cause.source,
                            count: cause.count ?? undefined,
                          }}
                        />
                      ),
                  })),
                ],
              },
            ]}
          />
        </Visualization>
      )}
    </div>
  );
}
