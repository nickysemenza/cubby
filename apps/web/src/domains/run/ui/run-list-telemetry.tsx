import { runStatus } from "@cubby/schemas/run-fields";
import { useQuery } from "@tanstack/react-query";

import { defineListOverride } from "~/entity/list-columns/types";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { ActivityCalendarCard } from "~/ui/data-ink/activity-calendar-card";
import { EChartSparkBars } from "~/ui/data-ink/spark-echarts";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";

function RunsTelemetry() {
  const last = householdLocalDate();
  const first = shiftPlainDate(last, -83);
  const health = useQuery(machinery.healthDigest.queryOptions({}));
  const volume = useQuery(
    plot.query.queryOptions({
      dateFrom: first,
      dateTo: last,
      granularity: "day",
      compare: "none",
      series: [
        {
          metric: "run.count",
          groupBy: "status",
          topN: runStatus.options.length,
        },
      ],
    }),
  );
  const data = volume.data;
  const all = data?.series.find(({ role }) => role === "rollup");
  const buckets = data?.buckets ?? [];
  const days = buckets.flatMap((bucket, index) => {
    const count = all?.values[index];
    return count == null ? [] : [{ date: bucket.start, count }];
  });
  const today = days.find(({ date }) => date === last)?.count;
  const failures =
    data?.series.filter(
      ({ breakdownKey }) =>
        breakdownKey === "failed" || breakdownKey === "dispatch_failed",
    ) ?? [];
  const failed =
    all?.total == null || failures.some(({ total }) => total === null)
      ? null
      : failures.reduce((sum, { total }) => sum + (total ?? 0), 0);
  const reading = (count: number | null | undefined) =>
    count == null ? "—" : formatCount(count);
  return (
    <div className="grid min-w-0 gap-3">
      <KeyNumbers
        layout="strip"
        label="Run telemetry"
        items={[
          {
            id: "active",
            label: "Active",
            value: reading(health.data?.data?.activeRuns),
            context: health.data?.meta.fromCache
              ? "Latest retained snapshot"
              : undefined,
          },
          {
            id: "stalled",
            label: "Stalled",
            value: reading(health.data?.data?.stalledRuns),
          },
          {
            id: "failed",
            label: "Failed",
            value: reading(failed),
            context: "Runs created in the last 12 weeks",
          },
          {
            id: "volume",
            label: "Runs today",
            value: reading(today),
            context: today == null ? undefined : "Pacific day · partial",
            spark:
              all && buckets.length ? (
                <EChartSparkBars
                  values={all.values.slice(-7)}
                  periods={buckets.slice(-7).map(({ start }) => start)}
                  partialLast={buckets.at(-1)?.isPartial}
                  label="Daily runs, last 7 days"
                  formatValue={formatCount}
                />
              ) : undefined,
          },
        ]}
      />
      {volume.isPending ? (
        <Skeleton className="h-36 w-full" aria-label="Loading run volume" />
      ) : null}
      {volume.isError ? (
        <ErrorDisplay
          title="Run volume"
          error={volume.error}
          onRetry={() => void volume.refetch()}
        />
      ) : null}
      {health.isError ? (
        <ErrorDisplay
          title="Run health"
          error={health.error}
          onRetry={() => void health.refetch()}
        />
      ) : null}
      {all && days.length === buckets.length && days.length > 0 ? (
        <ActivityCalendarCard
          title="Daily run volume"
          rowsLabel="Runs created per day"
          days={days}
          from={first}
          to={last}
          describeDay={({ date, count }) =>
            `${date} · ${formatCount(count)} runs${date === last ? " · partial" : ""}`
          }
        />
      ) : null}
    </div>
  );
}

export const systemRunsOverride = defineListOverride({
  use: () => ({ above: () => <RunsTelemetry /> }),
});
