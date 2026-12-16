import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { PlotGranularity, PlotSeriesRequest } from "@cubby/schemas/plot";
import { useQuery } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";

import {
  AnalyticsRangeControls,
  AnalyticsToolbar,
  QueryErrorSheet,
} from "~/domains/plot/ui/analytics-chrome";
import { PlotCanvas } from "~/domains/plot/ui/plot-canvas";
import {
  buildExploreSearch,
  formatHoursMinutes,
  formatPlotValue,
} from "~/domains/plot/ui/plot-format";
import { formatSeriesSampleCount } from "~/domains/plot/ui/plot-layout";
import { useAnalyticsWindow } from "~/domains/plot/ui/use-analytics-window";
import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { KeyNumbers, type KeyNumber } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import { HeartRateVariabilityIcon } from "~/ui/icons/heart-rate-variability.gen";
import { HeartRateIcon } from "~/ui/icons/heart-rate.gen";
import { SleepIcon } from "~/ui/icons/sleep.gen";
import { StepsIcon } from "~/ui/icons/steps.gen";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

/** Nightly bars up to a quarter; weekly averages beyond. */
function healthGranularity(spanDays: number): PlotGranularity {
  return spanDays <= 92 ? "day" : "week";
}

export function HealthSleepTrends({
  member: externalMember,
  hideMemberPicker = false,
}: {
  member?: LedgerPartyShortcode;
  hideMemberPicker?: boolean;
} = {}) {
  const [internalMember, setInternalMember] = useState<
    LedgerPartyShortcode | undefined
  >();
  const analyticsWindow = useAnalyticsWindow({
    defaultRange: "30d",
    granularityFor: healthGranularity,
  });
  const { dateFrom, dateTo, isAllTime, granularity } = analyticsWindow;
  const syncGroupId = useId();

  const member = hideMemberPicker ? externalMember : internalMember;
  const status = useQuery({
    ...health.status.queryOptions({ member }),
    enabled: !hideMemberPicker,
  });
  const memberFilters = member ? { member } : undefined;
  const laneSeries: PlotSeriesRequest[] = useMemo(() => {
    const filters = member ? { member } : undefined;
    return [
      { metric: "health.sleep_duration", filters },
      { metric: "health.steps", filters },
      { metric: "health.resting_hr", filters },
      { metric: "health.hrv", filters },
    ];
  }, [member]);

  const sleepStagesQuery = useQuery(
    plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare: "none",
      trimLeadingEmpty: isAllTime || undefined,
      series: [
        {
          metric: "health.sleep_stages",
          groupBy: "sleepStage",
          filters: memberFilters,
        },
      ],
    }),
  );

  // Query `health.sleep_duration` for the KPI average + sleep hero reference line,
  // but render only non-sleep metrics in the synced wellness lanes below.
  const lanesQuery = useQuery(
    plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare: "none",
      trimLeadingEmpty: isAllTime || undefined,
      series: laneSeries,
    }),
  );

  const sleepDurationSeries = lanesQuery.data?.series.find(
    (s) => s.metric === "health.sleep_duration",
  );
  const stepsSeries = lanesQuery.data?.series.find(
    (s) => s.metric === "health.steps",
  );
  const rhrSeries = lanesQuery.data?.series.find(
    (s) => s.metric === "health.resting_hr",
  );
  const hrvSeries = lanesQuery.data?.series.find(
    (s) => s.metric === "health.hrv",
  );

  const nonSleepLanesData = useMemo(() => {
    if (!lanesQuery.data) return null;
    return {
      ...lanesQuery.data,
      series: lanesQuery.data.series.filter(
        (s) => s.metric !== "health.sleep_duration",
      ),
    };
  }, [lanesQuery.data]);

  const kpiItems: KeyNumber[] = useMemo(
    () => [
      {
        id: "avg-sleep",
        label: "Avg sleep",
        icon: SleepIcon,
        value: formatPlotValue(sleepDurationSeries?.total, "hours"),
        context: `${formatSeriesSampleCount(
          sleepDurationSeries ?? { countNoun: ["night", "nights"] },
          sleepDurationSeries?.count ?? 0,
        )} recorded`,
      },
      {
        id: "avg-steps",
        label: "Avg steps",
        icon: StepsIcon,
        value: formatPlotValue(stepsSeries?.total, "steps", true),
        context: "Highest single source/day",
      },
      {
        id: "resting-hr",
        label: "Resting HR",
        icon: HeartRateIcon,
        value: formatPlotValue(rhrSeries?.total, "bpm"),
        context: "Daily mean",
      },
      {
        id: "hrv",
        label: "HRV (SDNN)",
        icon: HeartRateVariabilityIcon,
        value: formatPlotValue(hrvSeries?.total, "ms"),
        context: "Daily mean",
      },
    ],
    [hrvSeries, rhrSeries, sleepDurationSeries, stepsSeries],
  );

  // Explore opens on the same health lanes, member, and window shown here.
  const exploreSearch = useMemo(
    () =>
      buildExploreSearch({
        from: analyticsWindow.storedFrom,
        to: isAllTime ? undefined : dateTo,
        granularity,
        layout: "lanes",
        series: laneSeries,
      }),
    [analyticsWindow.storedFrom, dateTo, granularity, isAllTime, laneSeries],
  );

  const sleepAverageLine =
    sleepDurationSeries?.total != null
      ? {
          value: sleepDurationSeries.total,
          label: `Avg ${formatHoursMinutes(sleepDurationSeries.total)}`,
        }
      : null;

  return (
    <Stack gap="md">
      <AnalyticsToolbar exploreSearch={exploreSearch}>
        {!hideMemberPicker && (status.data?.members.length ?? 0) > 1 ? (
          <Picker
            mode="segmented"
            compact
            label="Member"
            value={member ?? status.data?.member ?? ""}
            onValueChange={(val) =>
              val && setInternalMember(val as LedgerPartyShortcode)
            }
            options={(status.data?.members ?? []).map((item) => ({
              value: item.id,
              label: item.name,
            }))}
          />
        ) : null}

        <AnalyticsRangeControls
          analyticsWindow={analyticsWindow}
          label="Health window"
        />
      </AnalyticsToolbar>

      <KeyNumbers
        layout="strip"
        label="Health summary"
        loadingCount={lanesQuery.isLoading && !lanesQuery.data ? 4 : undefined}
        items={kpiItems}
      />

      {/* Sleep duration & stages: asleep stages above 0, Awake below 0 */}
      {sleepStagesQuery.error ? (
        <QueryErrorSheet label="sleep data" error={sleepStagesQuery.error} />
      ) : sleepStagesQuery.isLoading && !sleepStagesQuery.data ? (
        <Skeleton className="rounded-card h-[320px] w-full" />
      ) : sleepStagesQuery.data ? (
        <PlotCanvas
          data={sleepStagesQuery.data}
          layout="breakdown"
          title="Sleep duration & stages"
          subtitle={
            granularity === "week"
              ? "Weekly average stages · awake time shown below zero"
              : "Nightly stages · awake time shown below zero"
          }
          height={300}
          negativeKeys={["awake"]}
          averageLine={sleepAverageLine}
          yAxisInterval={2}
          connectGroup={syncGroupId}
          emptyMessage="No sleep recordings in this window"
          emptyDescription="Sleep stages sync automatically from Apple Health. Missing nights stay blank."
          footer={
            <Disclosure
              summary="How nights are counted"
              className="text-xs text-muted-foreground"
            >
              <p className="mt-1.5">
                Nights are grouped by wake date (18:00–18:00 local window).
                Overlapping device intervals are unioned so dual trackers never
                double-count; missing nights stay blank rather than zero.
              </p>
            </Disclosure>
          }
          csvFilename={`cubby-sleep-stages-${dateFrom}-${dateTo}.csv`}
        />
      ) : null}

      {/* Synced wellness lanes (Steps, Resting HR, HRV — no duplicate sleep lane) */}
      {lanesQuery.error && !sleepStagesQuery.error ? (
        <QueryErrorSheet label="wellness trends" error={lanesQuery.error} />
      ) : lanesQuery.isLoading && !nonSleepLanesData ? (
        <Skeleton className="rounded-card h-[380px] w-full" />
      ) : nonSleepLanesData ? (
        <PlotCanvas
          data={nonSleepLanesData}
          layout="lanes"
          title="Synced wellness lanes"
          subtitle="Hover any day to inspect steps, resting heart rate, and HRV alongside sleep"
          connectGroup={syncGroupId}
          csvFilename={`cubby-health-lanes-${dateFrom}-${dateTo}.csv`}
        />
      ) : null}
    </Stack>
  );
}
