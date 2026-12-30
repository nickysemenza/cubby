import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type {
  PlotBucket,
  PlotCompareMode,
  PlotGranularity,
  PlotSeriesOut,
  PlotSeriesRequest,
  PlotUnit,
} from "@cubby/schemas/plot";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo, useState, type ReactNode } from "react";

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
import { SLEEP_STAGE_COLORS } from "~/lib/chart-theme";
import { SeriesCursorProvider } from "~/ui/data-ink/series-cursor";
import { EChartRangePill, EChartSparkLine } from "~/ui/data-ink/spark-echarts";
import { WaffleChart, type WaffleSegment } from "~/ui/data-ink/waffle-chart";
import { KeyNumbers, type KeyNumber } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { HeartRateVariabilityIcon } from "~/ui/icons/heart-rate-variability.gen";
import { HeartRateIcon } from "~/ui/icons/heart-rate.gen";
import { SleepIcon } from "~/ui/icons/sleep.gen";
import { StepsIcon } from "~/ui/icons/steps.gen";
import { buttonVariants } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { NORMAL_DAYS, personalNormal, weekVsMonth } from "./health-normals";

function signed(delta: number, unit: PlotUnit): string {
  const text = formatPlotValue(Math.abs(delta), unit, true);
  return (delta > 0 ? "+" : delta < 0 ? "−" : "±") + text;
}

/** A KPI tile's trend: the window's readings, synced to the page cursor. */
function VitalSpark({
  series,
  buckets,
  normal,
  granularity,
}: {
  series: PlotSeriesOut | undefined;
  buckets: readonly PlotBucket[];
  /** Draw the 30-day personal normal pill under the spark (vitals). */
  normal?: boolean;
  granularity?: PlotGranularity;
}): ReactNode {
  if (!series || !series.values.some((v) => v != null)) return null;
  const periods = buckets.map((b) => b.key);
  const range =
    normal && granularity === "day"
      ? personalNormal(series.values, buckets)
      : null;
  const format = (v: number) => formatPlotValue(v, series.unit);
  return (
    <span className="flex flex-col items-start gap-1">
      <EChartSparkLine
        values={series.values}
        periods={periods}
        partialLast={buckets.at(-1)?.isPartial}
        width={64}
        height={20}
        label={`${series.label} by ${buckets.length > 1 ? "period" : "day"}`}
        describe={(i) =>
          (buckets[i]?.label ?? "") +
          ", " +
          (series.values[i] == null ? "no reading" : format(series.values[i]))
        }
        formatValue={format}
      />
      {range ? (
        <EChartRangePill
          min={range.min}
          max={range.max}
          low={range.low}
          high={range.high}
          p50={range.p50}
          value={range.latest}
          width={64}
          height={14}
          label={`Latest ${format(range.latest)}; last ${NORMAL_DAYS} days' middle half ${format(range.low)}–${format(range.high)}, median ${format(range.p50)}`}
        />
      ) : null}
    </span>
  );
}

/** "7d 7h 34m · +18m vs 30d" from daily readings, or the fallback context. */
function weekContext(
  series: PlotSeriesOut | undefined,
  buckets: readonly PlotBucket[],
  granularity: PlotGranularity,
  fallback: string,
): string {
  if (!series || granularity !== "day") return fallback;
  const change = weekVsMonth(series.values, buckets);
  if (!change) return fallback;
  return `7d ${formatPlotValue(change.week, series.unit, true)} · ${signed(change.delta, series.unit)} vs 30d`;
}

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

  const member = hideMemberPicker ? externalMember : internalMember;
  const status = useQuery({
    ...health.status.queryOptions({ member }),
    enabled: !hideMemberPicker,
  });
  const [comparison, setComparison] = useState<PlotCompareMode>("none");
  const compare = isAllTime ? "none" : comparison;
  const laneSeries: PlotSeriesRequest[] = useMemo(() => {
    const filters = member ? { member } : undefined;
    return [
      { metric: "health.sleep_duration", filters },
      { metric: "health.steps", filters },
      { metric: "health.resting_hr", filters },
      { metric: "health.sleeping_hr", filters },
      { metric: "health.hrv", filters },
    ];
  }, [member]);

  const bodyCompSeries: PlotSeriesRequest[] = useMemo(() => {
    const filters = member ? { member } : undefined;
    return [
      { metric: "coaching.scale_weight", filters },
      { metric: "health.lean_body_mass", filters },
      { metric: "health.body_fat", filters },
      { metric: "health.bmi", filters },
    ];
  }, [member]);

  // Use a single request so duration and stages share the same authorized nights.
  const lanesQuery = useQuery(
    plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare,
      trimLeadingEmpty: isAllTime || undefined,
      series: [
        ...laneSeries,
        {
          metric: "health.sleep_stages",
          groupBy: "sleepStage",
          filters: member ? { member } : undefined,
        },
      ],
    }),
  );

  // Kept separate so body composition never blocks sleep/vitals on coaching replay.
  const bodyCompQuery = useQuery(
    plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare,
      trimLeadingEmpty: isAllTime || undefined,
      series: bodyCompSeries,
    }),
  );

  const stages = useMemo(
    () =>
      lanesQuery.data && {
        ...lanesQuery.data,
        series: lanesQuery.data.series.filter(
          (s) => s.metric === "health.sleep_stages",
        ),
      },
    [lanesQuery.data],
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
        (s) =>
          s.metric !== "health.sleep_duration" &&
          s.metric !== "health.sleep_stages",
      ),
    };
  }, [lanesQuery.data]);

  const laneBuckets = lanesQuery.data?.buckets;
  const kpiItems: KeyNumber[] = useMemo(() => {
    const buckets = laneBuckets ?? [];
    return [
      {
        id: "avg-sleep",
        label: "Avg sleep",
        icon: SleepIcon,
        value: formatPlotValue(sleepDurationSeries?.total, "hours"),
        spark: <VitalSpark series={sleepDurationSeries} buckets={buckets} />,
        context: weekContext(
          sleepDurationSeries,
          buckets,
          granularity,
          `${formatSeriesSampleCount(
            sleepDurationSeries ?? { countNoun: ["night", "nights"] },
            sleepDurationSeries?.count ?? 0,
          )} recorded`,
        ),
      },
      {
        id: "avg-steps",
        label: "Avg steps",
        icon: StepsIcon,
        value: formatPlotValue(stepsSeries?.total, "steps", true),
        spark: <VitalSpark series={stepsSeries} buckets={buckets} />,
        context: weekContext(
          stepsSeries,
          buckets,
          granularity,
          "Highest single source/day",
        ),
      },
      {
        id: "resting-hr",
        label: "Resting HR",
        icon: HeartRateIcon,
        value: formatPlotValue(rhrSeries?.total, "bpm"),
        spark: (
          <VitalSpark
            series={rhrSeries}
            buckets={buckets}
            granularity={granularity}
            normal
          />
        ),
        context: weekContext(rhrSeries, buckets, granularity, "Daily mean"),
      },
      {
        id: "hrv",
        label: "HRV (SDNN)",
        icon: HeartRateVariabilityIcon,
        value: formatPlotValue(hrvSeries?.total, "ms"),
        spark: (
          <VitalSpark
            series={hrvSeries}
            buckets={buckets}
            granularity={granularity}
            normal
          />
        ),
        context: weekContext(hrvSeries, buckets, granularity, "Daily mean"),
      },
    ];
  }, [
    granularity,
    hrvSeries,
    laneBuckets,
    rhrSeries,
    sleepDurationSeries,
    stepsSeries,
  ]);

  const periods = useMemo(() => {
    const base = laneBuckets ?? bodyCompQuery.data?.buckets ?? [];
    return base.map((bucket) => bucket.key);
  }, [bodyCompQuery.data?.buckets, laneBuckets]);

  // Explore opens on the same health lanes, member, and window shown here.
  const exploreSearch = useMemo(
    () =>
      buildExploreSearch({
        from: analyticsWindow.storedFrom,
        to: isAllTime ? undefined : dateTo,
        granularity,
        layout: "lanes",
        compare,
        series: laneSeries,
      }),
    [
      analyticsWindow.storedFrom,
      dateTo,
      granularity,
      isAllTime,
      laneSeries,
      compare,
    ],
  );

  const bodyCompExploreSearch = useMemo(
    () =>
      buildExploreSearch({
        from: analyticsWindow.storedFrom,
        to: isAllTime ? undefined : dateTo,
        granularity,
        layout: "lanes",
        compare,
        series: bodyCompSeries,
      }),
    [
      analyticsWindow.storedFrom,
      dateTo,
      granularity,
      isAllTime,
      bodyCompSeries,
      compare,
    ],
  );

  const sleepAverageLine =
    sleepDurationSeries?.total != null
      ? {
          value: sleepDurationSeries.total,
          label: `Avg ${formatHoursMinutes(sleepDurationSeries.total)}`,
        }
      : null;

  const sleepWaffle = useMemo(() => {
    const series = stages?.series ?? [];
    const positive = series.filter(
      (s): s is PlotSeriesOut & { total: number } =>
        s.breakdownKey !== "awake" &&
        s.total != null &&
        Number.isFinite(s.total) &&
        s.total > 0,
    );
    const totalHours = positive.reduce((sum, s) => sum + s.total, 0);
    if (positive.length === 0 || totalHours <= 0) return null;
    const segments: WaffleSegment[] = positive.map((s) => {
      const share = Math.round((s.total / totalHours) * 100);
      return {
        key: s.breakdownKey ?? s.id,
        label: s.label,
        value: s.total,
        detail: `${formatHoursMinutes(s.total)} · ${share}%`,
        color:
          (SLEEP_STAGE_COLORS as Readonly<Record<string, string>>)[
            s.breakdownKey ?? ""
          ] ?? "var(--chart-neutral)",
      };
    });
    const unspecified = series.find(
      (stage) => stage.breakdownKey === "asleepUnspecified",
    );
    const nights = positive[0]?.meta?.sampleCount;
    const share = Math.round(((unspecified?.total ?? 0) / totalHours) * 100);
    const previousHours = series.reduce(
      (sum, stage) =>
        stage.breakdownKey === "awake" ? sum : sum + (stage.compareTotal ?? 0),
      0,
    );
    const previousShare =
      previousHours > 0
        ? Math.round(((unspecified?.compareTotal ?? 0) / previousHours) * 100)
        : null;
    return { segments, totalHours, nights, share, previousShare };
  }, [stages]);

  return (
    <SeriesCursorProvider periods={periods}>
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
          {!isAllTime ? (
            <Picker
              mode="segmented"
              compact
              label="Compare wellness"
              value={comparison}
              onValueChange={(value) => {
                if (
                  value === "none" ||
                  value === "previous_period" ||
                  value === "prior_year"
                )
                  setComparison(value);
              }}
              options={[
                { value: "none", label: "No comparison" },
                { value: "previous_period", label: "Previous period" },
                { value: "prior_year", label: "Prior year" },
              ]}
            />
          ) : null}
        </AnalyticsToolbar>
        {lanesQuery.data?.warnings.map((warning) => (
          <p key={warning} className="text-sm text-muted-foreground">
            {warning}
          </p>
        ))}

        <KeyNumbers
          layout="strip"
          label="Health summary"
          loadingCount={
            lanesQuery.isLoading && !lanesQuery.data ? 4 : undefined
          }
          items={kpiItems}
        />

        {/* Sleep duration & stages: asleep stages above 0, Awake below 0 */}
        {lanesQuery.error ? (
          <QueryErrorSheet label="sleep data" error={lanesQuery.error} />
        ) : lanesQuery.isLoading && !stages ? (
          <Skeleton className="h-[320px] w-full rounded-sheet" />
        ) : stages ? (
          <PlotCanvas
            data={stages}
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
            emptyMessage="No sleep recordings in this window"
            emptyDescription="Sleep stages sync automatically from Apple Health. Missing nights stay blank."
            footer={
              <Disclosure
                summary="How nights are counted"
                className="text-xs text-muted-foreground"
              >
                <p className="mt-1.5">
                  Nights are grouped by wake date (18:00–18:00 local window).
                  Overlapping device intervals are unioned so dual trackers
                  never double-count. Missing nights stay blank. Unspecified
                  sleep counts toward time asleep. A change in how often a
                  device reports stages can change the mix. Awake time is
                  excluded.
                </p>
              </Disclosure>
            }
            csvFilename={`cubby-sleep-stages-${dateFrom}-${dateTo}.csv`}
          />
        ) : null}

        {sleepWaffle ? (
          <Panel tone="default" flush className="p-3.5">
            <WaffleChart
              title="Share of time asleep"
              subtitle={[
                sleepWaffle.nights != null
                  ? `${sleepWaffle.nights} recorded ${sleepWaffle.nights === 1 ? "night" : "nights"}`
                  : "Average per recorded night",
                `${sleepWaffle.share}% unspecified`,
                sleepWaffle.previousShare !== null
                  ? `${sleepWaffle.previousShare}% unspecified in the comparison period`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
              summary={formatHoursMinutes(sleepWaffle.totalHours)}
              segments={sleepWaffle.segments}
              total={sleepWaffle.totalHours}
              ariaLabel="Sleep stage breakdown across the selected window"
            />
          </Panel>
        ) : null}

        {/* Synced wellness lanes (Steps, Resting HR, HRV — no duplicate sleep lane) */}
        {lanesQuery.isLoading && !nonSleepLanesData ? (
          <Skeleton className="h-[380px] w-full rounded-sheet" />
        ) : nonSleepLanesData ? (
          <PlotCanvas
            data={nonSleepLanesData}
            layout="lanes"
            title="Synced wellness lanes"
            subtitle="Hover, drag or arrow through any day to read steps, resting and sleeping heart rate, and HRV alongside sleep"
            csvFilename={`cubby-health-lanes-${dateFrom}-${dateTo}.csv`}
          />
        ) : null}

        {/* Body composition (Scale weight, Lean body mass, Body fat %, BMI) */}
        {bodyCompQuery.error ? (
          <QueryErrorSheet
            label="body composition data"
            error={bodyCompQuery.error}
          />
        ) : bodyCompQuery.isLoading && !bodyCompQuery.data ? (
          <Skeleton className="h-[380px] w-full rounded-sheet" />
        ) : bodyCompQuery.data ? (
          <PlotCanvas
            data={bodyCompQuery.data}
            layout="lanes"
            title="Body composition"
            subtitle="Scale weight, lean body mass, body fat %, and BMI from Apple Health (InBody preferred)"
            emptyMessage="No body composition readings in this window"
            emptyDescription="Weight, lean body mass, body fat %, and BMI sync from Apple Health. Try 90D, 1Y, or All for longer history."
            footer={
              <Row align="start" gap="sm" className="flex-wrap justify-between">
                <Disclosure
                  summary="How body composition is measured"
                  className="text-xs text-muted-foreground"
                >
                  <p className="mt-1.5">
                    When multiple apps write a body-composition reading on the
                    same day, InBody takes precedence. Apple Health records lean
                    body mass (fat-free mass), not skeletal muscle mass. On days
                    with scale weight and body fat % but no direct lean body
                    mass sample (such as earlier InBody scans), lean body mass
                    is derived as weight × (1 − body fat %).
                  </p>
                </Disclosure>
                <Link
                  to="/explore"
                  search={bodyCompExploreSearch}
                  aria-label="Open body composition in Explore"
                  className={cn(
                    buttonVariants({ size: "sm", variant: "ghost" }),
                    "shrink-0 gap-1.5 text-muted-foreground hover:text-foreground",
                  )}
                >
                  Open in Explore
                  <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
                </Link>
              </Row>
            }
            csvFilename={`cubby-body-composition-${dateFrom}-${dateTo}.csv`}
          />
        ) : null}
      </Stack>
    </SeriesCursorProvider>
  );
}
