import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useState } from "react";

import { PlotCanvas } from "~/domains/plot/ui/plot-canvas";
import {
  buildExploreSearch,
  formatPlotValue,
} from "~/domains/plot/ui/plot-format";
import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { householdDaysAgo, householdLocalDate } from "~/lib/household-date";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

const WINDOWS = [
  { id: "14d", label: "14D", days: 14 },
  { id: "30d", label: "30D", days: 30 },
  { id: "60d", label: "60D", days: 60 },
  { id: "90d", label: "90D", days: 90 },
] as const;

export function HealthSleepTrends() {
  const [member, setMember] = useState<LedgerPartyShortcode | undefined>();
  const [windowId, setWindowId] =
    useState<(typeof WINDOWS)[number]["id"]>("30d");

  const status = useQuery(health.status.queryOptions({ member }));
  const activeWindow = WINDOWS.find((w) => w.id === windowId) ?? WINDOWS[1];
  const dateTo = householdLocalDate();
  const dateFrom = householdDaysAgo(activeWindow.days - 1);

  const sleepStagesQuery = useQuery(
    plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity: "day",
      compare: "none",
      series: [
        {
          metric: "health_sleep_stages",
          groupBy: "sleepStage",
          filters: member ? { member } : undefined,
        },
      ],
    }),
  );

  const lanesQuery = useQuery(
    plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity: "day",
      compare: "none",
      series: [
        {
          metric: "health_sleep_duration",
          filters: member ? { member } : undefined,
        },
        {
          metric: "health_steps",
          filters: member ? { member } : undefined,
        },
        {
          metric: "health_resting_hr",
          filters: member ? { member } : undefined,
        },
        {
          metric: "health_hrv",
          filters: member ? { member } : undefined,
        },
      ],
    }),
  );

  const sleepDurationSeries = lanesQuery.data?.series.find(
    (s) => s.metric === "health_sleep_duration",
  );
  const stepsSeries = lanesQuery.data?.series.find(
    (s) => s.metric === "health_steps",
  );
  const rhrSeries = lanesQuery.data?.series.find(
    (s) => s.metric === "health_resting_hr",
  );
  const hrvSeries = lanesQuery.data?.series.find(
    (s) => s.metric === "health_hrv",
  );

  return (
    <Stack gap="md">
      <Row justify="between" align="center" className="flex-wrap gap-2">
        <Row gap="xs" align="center" className="flex-wrap">
          {status.data?.members.map((item) => (
            <Button
              key={item.id}
              size="sm"
              variant={item.id === status.data.member ? "secondary" : "ghost"}
              aria-pressed={item.id === status.data.member}
              onClick={() => setMember(item.id)}
            >
              {item.name}
            </Button>
          ))}
          <div className="inline-flex rounded-well border border-hairline bg-well p-0.5 text-xs">
            {WINDOWS.map((w) => (
              <button
                key={w.id}
                type="button"
                onClick={() => setWindowId(w.id)}
                className={cn(
                  "rounded-[5px] px-2.5 py-1 font-medium transition-colors",
                  windowId === w.id
                    ? "bg-card text-foreground-strong shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {w.label}
              </button>
            ))}
          </div>
        </Row>

        <Link
          to="/explore"
          search={buildExploreSearch({
            preset: "health-weight-calories-sleep-spend",
            from: dateFrom,
            to: dateTo,
            granularity: "day",
            layout: "lanes",
          })}
          className={buttonVariants({ size: "sm", variant: "secondary" })}
        >
          Correlate in Explore →
        </Link>
      </Row>

      {/* Summary KPIs */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <SunroomSheet className="p-4">
          <div className="text-xs text-muted-foreground">Avg sleep</div>
          <div className="mt-1 font-mono text-2xl font-semibold text-foreground-strong tabular-nums">
            {formatPlotValue(sleepDurationSeries?.total, "hours")}
          </div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            {sleepDurationSeries?.count ?? 0} nights recorded
          </div>
        </SunroomSheet>
        <SunroomSheet className="p-4">
          <div className="text-xs text-muted-foreground">Avg steps</div>
          <div className="mt-1 font-mono text-2xl font-semibold text-foreground-strong tabular-nums">
            {formatPlotValue(stepsSeries?.total, "steps", true)}
          </div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            Highest single source/day
          </div>
        </SunroomSheet>
        <SunroomSheet className="p-4">
          <div className="text-xs text-muted-foreground">Resting HR</div>
          <div className="mt-1 font-mono text-2xl font-semibold text-foreground-strong tabular-nums">
            {formatPlotValue(rhrSeries?.total, "bpm")}
          </div>
          <div className="mt-0.5 text-xs text-muted-foreground">Daily mean</div>
        </SunroomSheet>
        <SunroomSheet className="p-4">
          <div className="text-xs text-muted-foreground">HRV (SDNN)</div>
          <div className="mt-1 font-mono text-2xl font-semibold text-foreground-strong tabular-nums">
            {formatPlotValue(hrvSeries?.total, "ms")}
          </div>
          <div className="mt-0.5 text-xs text-muted-foreground">Daily mean</div>
        </SunroomSheet>
      </div>

      {/* Sleep duration & stages */}
      {sleepStagesQuery.error ? (
        <SunroomSheet className="border-destructive/40 p-4 text-sm text-destructive">
          {sleepStagesQuery.error instanceof Error
            ? sleepStagesQuery.error.message
            : "Could not load sleep data. Health archive access may be required."}
        </SunroomSheet>
      ) : sleepStagesQuery.isLoading && !sleepStagesQuery.data ? (
        <Skeleton className="rounded-card h-[320px] w-full" />
      ) : sleepStagesQuery.data ? (
        <PlotCanvas
          data={sleepStagesQuery.data}
          layout="breakdown"
          title="Sleep duration & stages"
          subtitle="Wake-date 18:00–18:00 local window · overlapping device intervals unioned · missing nights stay blank"
          height={300}
          csvFilename={`cubby-sleep-stages-${dateFrom}-${dateTo}.csv`}
        />
      ) : null}

      {/* Synced wellness lanes */}
      {lanesQuery.error && !sleepStagesQuery.error ? (
        <SunroomSheet className="border-destructive/40 p-4 text-sm text-destructive">
          {lanesQuery.error instanceof Error
            ? lanesQuery.error.message
            : "Could not load wellness trends."}
        </SunroomSheet>
      ) : lanesQuery.isLoading && !lanesQuery.data ? (
        <Skeleton className="rounded-card h-[460px] w-full" />
      ) : lanesQuery.data ? (
        <PlotCanvas
          data={lanesQuery.data}
          layout="lanes"
          title="Synced wellness lanes"
          subtitle="Hover any day to inspect sleep, steps, resting heart rate, and HRV together"
          csvFilename={`cubby-health-lanes-${dateFrom}-${dateTo}.csv`}
        />
      ) : null}
    </Stack>
  );
}
