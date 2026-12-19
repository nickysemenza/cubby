import { runStatus } from "@cubby/schemas/run-fields";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { defineListOverride } from "~/entity/list-columns/types";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { formatInstant } from "~/lib/date-format";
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
  const missingDates = buckets.flatMap((bucket, index) =>
    all?.values[index] == null ? [bucket.start] : [],
  );
  const hourly = health.data?.data?.runsByHour;
  const pulseMeta = health.data?.meta;
  const cached = pulseMeta?.fromCache;
  const latestHour = cached ? "Hour ending at snapshot" : "Last hour";
  const hourReference = cached ? "before snapshot" : "ago";
  const periods = useMemo(
    () =>
      hourly
        ? hourly.map((_, i) =>
            i === 23
              ? latestHour
              : `${24 - i}–${23 - i} hours ${hourReference}`,
          )
        : [],
    [hourly, latestHour, hourReference],
  );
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
    <div className="@container min-w-0">
      <div className="grid min-w-0 gap-3 @min-[46rem]:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="grid min-w-0 content-start gap-2">
          <h2 className="text-sm font-medium">Your runs and unassigned runs</h2>
          {cached ? (
            <p className="text-xs text-muted-foreground">
              {pulseMeta.computedAt ? (
                <>
                  Cached as of{" "}
                  <time dateTime={pulseMeta.computedAt}>
                    {formatInstant(pulseMeta.computedAt, "monthDayTime")}
                  </time>
                </>
              ) : (
                "No retained snapshot yet"
              )}
            </p>
          ) : null}
          <KeyNumbers
            className="[&>dl]:grid-cols-2 [&>dl>div:last-child]:col-span-2"
            layout="strip"
            label="Pulse for your runs and unassigned runs"
            items={[
              {
                id: "active",
                label: "Active",
                value: reading(health.data?.data?.activeRuns),
              },
              {
                id: "stalled",
                label: "Stalled",
                value: reading(health.data?.data?.stalledRuns),
              },
              {
                id: "volume",
                label: cached ? "24 hours before snapshot" : "Last 24 hours",
                value: reading(volume24h),
                spark: hourly ? (
                  <EChartSparkBars
                    values={hourly}
                    periods={periods}
                    label="Hourly volume for your runs and unassigned runs"
                    formatValue={formatCount}
                  />
                ) : undefined,
              },
            ]}
          />
          {health.isError ? (
            <ErrorDisplay
              title="Run health"
              error={health.error}
              onRetry={() => void health.refetch()}
            />
          ) : null}
        </div>
        <div className="grid min-w-0 content-start gap-2">
          <h2 className="text-sm font-medium">Household runs, all purposes</h2>
          <p className="text-xs text-muted-foreground">
            Runs created in the last 12 weeks · {reading(failed)} failed
          </p>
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
          {all && buckets.length > 0 ? (
            <ActivityCalendarCard
              title="Daily run volume"
              rowsLabel="Household runs created per day"
              days={days}
              missingDates={missingDates}
              dayStates={{ [last]: "partial" }}
              missingLabel="No data"
              weekStart={0}
              from={first}
              to={last}
              describeDay={({ date, count }) =>
                missingDates.includes(date)
                  ? `${date} · no data`
                  : `${date} · ${formatCount(count)} runs${date === last ? " · partial" : ""}`
              }
              footer="Household day counts by run creation date; today is partial."
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

export const systemRunsOverride = defineListOverride({
  use: () => ({ above: () => <RunsTelemetry /> }),
});
