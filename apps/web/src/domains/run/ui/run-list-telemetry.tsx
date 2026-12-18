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
  const hourly = health.data?.data?.runsByHour;
  const volume24h = hourly?.reduce((sum, n) => sum + n, 0);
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
    <div className="@container grid min-w-0 gap-3">
      <div className="grid min-w-0 gap-3 @min-[46rem]:grid-cols-[minmax(0,1fr)_18rem]">
        <KeyNumbers
          className="[&>dl]:h-full [&>dl]:grid-cols-2"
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
              label: "Last 24 hours",
              value: reading(volume24h),
              context: hourly ? "Hourly volume" : undefined,
              spark: hourly ? (
                <EChartSparkBars
                  values={hourly}
                  periods={hourly.map((_, i) =>
                    i === 23 ? "Last hour" : `${24 - i}–${23 - i} hours ago`,
                  )}
                  label="Hourly runs, last 24 hours"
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
    </div>
  );
}

export const systemRunsOverride = defineListOverride({
  use: () => ({ above: () => <RunsTelemetry /> }),
});
