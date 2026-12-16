import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";

import {
  AnalyticsToolbar,
  QueryErrorSheet,
} from "~/domains/plot/ui/analytics-chrome";
import { PlotCanvas } from "~/domains/plot/ui/plot-canvas";
import {
  ALL_TIME_LOOKBACK_DAYS,
  ALL_TIME_SEARCH_VALUE,
  buildExploreSearch,
  formatHoursMinutes,
  formatPlotValue,
} from "~/domains/plot/ui/plot-format";
import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { householdDaysAgo, householdLocalDate } from "~/lib/household-date";
import { KeyNumbers, type KeyNumber } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import { HeartRateVariabilityIcon } from "~/ui/icons/heart-rate-variability.gen";
import { HeartRateIcon } from "~/ui/icons/heart-rate.gen";
import { SleepIcon } from "~/ui/icons/sleep.gen";
import { StepsIcon } from "~/ui/icons/steps.gen";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

const WINDOWS = [
  { id: "14d", label: "14D", days: 14, granularity: "day" as const },
  { id: "30d", label: "30D", days: 30, granularity: "day" as const },
  { id: "60d", label: "60D", days: 60, granularity: "day" as const },
  { id: "90d", label: "90D", days: 90, granularity: "day" as const },
  { id: "365d", label: "1Y", days: 365, granularity: "week" as const },
  { id: "all", label: "All", days: 0, granularity: "week" as const },
] as const;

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
  const [windowId, setWindowId] =
    useState<(typeof WINDOWS)[number]["id"]>("30d");
  const syncGroupId = useId();

  const member = hideMemberPicker ? externalMember : internalMember;
  const status = useQuery({
    ...health.status.queryOptions({ member }),
    enabled: !hideMemberPicker,
  });
  const activeWindow = WINDOWS.find((w) => w.id === windowId) ?? WINDOWS[1];
  const isAllTime = activeWindow.id === "all";
  const dateTo = householdLocalDate();
  const dateFrom = isAllTime
    ? householdDaysAgo(ALL_TIME_LOOKBACK_DAYS)
    : householdDaysAgo(activeWindow.days - 1);

  const sleepStagesQuery = useQuery(
    plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity: activeWindow.granularity,
      compare: "none",
      trimLeadingEmpty: isAllTime || undefined,
      series: [
        {
          metric: "health_sleep_stages",
          groupBy: "sleepStage",
          filters: member ? { member } : undefined,
        },
      ],
    }),
  );

  // Query `health_sleep_duration` for the KPI average + sleep hero reference line,
  // but render only non-sleep metrics in the synced wellness lanes below.
  const lanesQuery = useQuery(
    plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity: activeWindow.granularity,
      compare: "none",
      trimLeadingEmpty: isAllTime || undefined,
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

  const nonSleepLanesData = useMemo(() => {
    if (!lanesQuery.data) return null;
    return {
      ...lanesQuery.data,
      series: lanesQuery.data.series.filter(
        (s) => s.metric !== "health_sleep_duration",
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
        context: `${sleepDurationSeries?.count ?? 0} nights recorded`,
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

  const exploreSearch = useMemo(
    () =>
      buildExploreSearch({
        preset: "health-weight-calories-sleep-spend",
        from: isAllTime ? ALL_TIME_SEARCH_VALUE : dateFrom,
        to: dateTo,
        granularity: activeWindow.granularity,
        layout: "lanes",
      }),
    [activeWindow.granularity, dateFrom, dateTo, isAllTime],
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

        <Picker
          mode="segmented"
          compact
          label="Health window"
          value={windowId}
          onValueChange={(val) =>
            val && setWindowId(val as (typeof WINDOWS)[number]["id"])
          }
          options={WINDOWS.map((w) => ({ value: w.id, label: w.label }))}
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
            activeWindow.granularity === "week"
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
