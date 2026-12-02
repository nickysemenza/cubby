import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type { ListGroupSummary } from "@cubby/schemas/pagination";
import {
  workRecordTypeOptions,
  type WorkQueueOut,
} from "@cubby/schemas/work-queue";
import { type ReactNode, useMemo, useState } from "react";

import type { GroupSummaryModel } from "~/entity/entity-list/group-drill-down";
import { EntityPivot } from "~/entity/entity-list/pivot/entity-pivot";
import type { PivotShare } from "~/entity/entity-list/pivot/pivot-model";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatPercent } from "~/lib/number-format";
import {
  type IndexedSection,
  IndexedSections,
} from "~/ui/data-table/indexed-sections";
import { ListLoadingSkeleton } from "~/ui/feedback/loading-skeletons";
import { Button } from "~/ui/primitives/button";
import {
  Visualization,
  visualizationState,
} from "~/ui/visualizations/visualization";

/**
 * Queue counts adapt to the same full-population model as entity-list pivots.
 * Summary is one sheet of bands, one per reason: its count, share and oldest
 * record day in the gutter, and its records beside them.
 */
export function WorkQueueSummary({
  meta,
  pivot,
  isLoading,
  isTransitioning,
  error,
  onRetry,
  onDrill,
  renderRecords,
}: {
  meta:
    | Pick<WorkQueueOut["meta"], "totalCount" | "summary" | "reasons">
    | undefined;
  pivot: boolean;
  isLoading: boolean;
  isTransitioning: boolean;
  error: unknown;
  onRetry: () => void;
  onDrill: (path: readonly string[]) => void;
  /** One reason's records, in its band. */
  renderRecords: (reason: string) => ReactNode;
}) {
  const [share, setShare] = useState<PivotShare>("count");
  const current = isTransitioning ? undefined : meta;
  const model = useMemo<GroupSummaryModel | undefined>(() => {
    if (!current?.summary || current.totalCount === undefined) return undefined;
    const totalCount = current.totalCount;
    const totals = new Map<string, number>();
    for (const cell of current.summary.cells)
      totals.set(cell.reason, (totals.get(cell.reason) ?? 0) + cell.count);
    const overlapping =
      [...totals.values()].reduce((sum, value) => sum + value, 0) > totalCount;
    const reasonLabel = (key: string) =>
      current.reasons.find((reason) => reason.value === key)?.label ?? key;
    const typeLabel = (key: string | null) =>
      workRecordTypeOptions.find((type) => type.value === key)?.label ??
      "Problem";
    const group = (
      path: string[],
      label: string,
      count: number,
      parentCount: number,
    ): ListGroupSummary => ({
      key: JSON.stringify(path),
      path,
      label,
      count,
      parentCount,
      fraction: parentCount > 0 ? count / parentCount : null,
      overlapping,
    });
    return {
      groupBy: [{ key: "reason" }, { key: "recordType" }],
      groups: [
        ...[...totals].map(([reason, count]) =>
          group([reason], reasonLabel(reason), count, totalCount),
        ),
        ...current.summary.cells.map((cell) =>
          group(
            [cell.reason, cell.entity ?? FILTER_NONE],
            typeLabel(cell.entity),
            cell.count,
            totals.get(cell.reason) ?? 0,
          ),
        ),
      ],
      margins: current.summary.types.map((type) => ({
        dimensions: [1],
        path: [type.entity ?? FILTER_NONE],
        count: type.count,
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
  const oldest = useMemo(() => {
    const byReason = new Map<string, string>();
    for (const cell of current?.summary?.cells ?? []) {
      const prior = byReason.get(cell.reason);
      if (cell.oldest && (!prior || cell.oldest < prior))
        byReason.set(cell.reason, cell.oldest);
    }
    return byReason;
  }, [current]);
  if (current && current.totalCount === undefined)
    return (
      <p className="px-3.5 py-4 text-sm text-muted-foreground md:px-4">
        Open Records to browse available work while totals are unavailable.
      </p>
    );
  if (pivot)
    return (
      <div className="p-3.5 md:p-4">
        <div className="record-card overflow-hidden p-0!">
          <EntityPivot
            labels={["Reason", "Type"]}
            recordLabel={{ one: "work item", other: "work items" }}
            summary={model}
            isLoading={isLoading}
            isTransitioning={isTransitioning}
            error={error}
            onRetry={onRetry}
            share={share}
            onShareChange={setShare}
            onDrill={onDrill}
          />
        </div>
      </div>
    );

  const rows = (
    model?.groups.filter((group) => group.path.length === 1) ?? []
  ).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  const total = model?.totalCount ?? 0;
  const reasons = rows.map((row): IndexedSection => {
    const reason = row.path[0] ?? "";
    const since = oldest.get(reason);
    return {
      id: `work-reason-${reason.replaceAll(/[^\w-]/gu, "-")}`,
      title: row.label,
      count: row.count,
      share: row.count / (total || 1),
      path: [
        `${formatPercent(row.count / (total || 1))} of work`,
        since ? `oldest ${formatCalendarDay(since, "dateShort")}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      headerAction: (
        <Button variant="ghost" size="xs" onClick={() => onDrill(row.path)}>
          Open in Records
        </Button>
      ),
      content: renderRecords(reason),
    };
  });
  const state = visualizationState({
    data: model,
    isLoading: isLoading || isTransitioning,
    error,
    empty: rows.length === 0,
    onRetry,
  });
  return (
    <div className="p-3.5 md:p-4">
      {state.status === "loading" ? (
        <ListLoadingSkeleton label="Counting work by reason…" />
      ) : (
        <Visualization state={state} message="No work matches these filters.">
          <IndexedSections
            groups={[
              {
                id: "work-by-reason",
                title: "Work by reason",
                sections: [
                  {
                    id: "work-total",
                    title: "Work total",
                    bare: true,
                    content: (
                      <p className="text-xs text-muted-foreground">
                        <span className="font-mono font-semibold text-foreground-strong tabular-nums">
                          {formatCount(total)}
                        </span>{" "}
                        work {total === 1 ? "item" : "items"}. One record may
                        have several.
                        {model?.groups.some((group) => group.overlapping)
                          ? " An item can appear under several reasons; the total counts it once."
                          : null}
                      </p>
                    ),
                  },
                  ...reasons,
                ],
              },
            ]}
          />
        </Visualization>
      )}
    </div>
  );
}
