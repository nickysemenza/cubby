import type { CoachingDailyStateOut } from "@cubby/schemas/coaching";
import type {
  LineCustomSvgLayer,
  LineCustomSvgLayerProps,
  LineSvgLayer,
} from "@nivo/line";
import { useMemo } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { nivoChartTheme, nivoMotion } from "~/lib/nivo-theme";
import { formatCount } from "~/lib/number-format";
import { ChartTooltip } from "~/ui/data-ink/chart-tooltip";
import {
  type ChartRowsDatum,
  ChartSwatch,
  NivoChartCard,
} from "~/ui/data-ink/nivo-chart-card";
import { ResponsiveLine } from "~/ui/data-ink/nivo-responsive";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { PausedIcon } from "~/ui/icons/paused.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";
import { Badge } from "~/ui/primitives/badge";
import { EmptyState } from "~/ui/primitives/empty-state";

import {
  COMPLETENESS_LABELS,
  CONFIDENCE_DETAILS,
  CONFIDENCE_LABELS,
  HOLD_REASON_DETAILS,
  HOLD_REASON_LABELS,
  INTAKE_SOURCE_LABELS,
  WEIGHT_SOURCE_LABELS,
  type WeightUnit,
  confidenceBadgeVariant,
  formatKcal,
  formatSignedWeightDelta,
  formatWeight,
  formatWeightVelocity,
  kgToUnit,
} from "./coaching-model";

const TREND_COLOR = "var(--chart-1)";
const SCALE_COLOR = "var(--chart-4)";
const INTAKE_COLOR = "var(--chart-3)";
const BENCHMARK_COLOR = "var(--chart-5)";

export const WEIGHT_TREND_SERIES_ID = "Trend weight";
export const SCALE_WEIGHT_SERIES_ID = "Scale weight";
const IMPORTED_TREND_SERIES_ID = "Imported trend";

export const EXPENDITURE_SERIES_ID = "Adaptive expenditure";
export const LOGGED_INTAKE_SERIES_ID = "Logged intake";
const IMPORTED_EXPENDITURE_SERIES_ID = "Imported expenditure";

export interface CoachingChartSeries {
  id: string;
  color: string;
  data: Array<{ x: string; y: number | null }>;
}

/**
 * Evenly spaced date ticks across `[dates[0], dates[last]]` so adjacent labels
 * never collide on 14-day windows or side-by-side chart cards.
 */
export function selectSparseDateTicks(
  dates: readonly string[],
  maxTicks = 5,
): string[] {
  if (dates.length <= maxTicks || maxTicks <= 1) {
    return dates.length > 0 && maxTicks === 1 ? [dates[0]!] : [...dates];
  }
  const ticks: string[] = [];
  const lastIndex = dates.length - 1;
  for (let i = 0; i < maxTicks; i++) {
    const index = Math.round((i * lastIndex) / (maxTicks - 1));
    const date = dates[index];
    if (date && ticks[ticks.length - 1] !== date) {
      ticks.push(date);
    }
  }
  return ticks;
}

function paddedBounds(
  values: readonly number[],
  minSpan: number,
  padFraction = 0.12,
): { min: number; max: number } {
  if (values.length === 0) return { min: 0, max: minSpan };
  let min = values[0]!;
  let max = values[0]!;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = Math.max(minSpan, max - min);
  const pad = span * padFraction;
  return {
    min: Math.floor((min - pad) * 10) / 10,
    max: Math.ceil((max + pad) * 10) / 10,
  };
}

function isDefinedPosition(
  yValue: number | null,
  position: { x: number; y: number },
): boolean {
  return (
    yValue != null && Number.isFinite(position.x) && Number.isFinite(position.y)
  );
}

/**
 * Custom Nivo line layer that draws ONLY continuous smoothed trend lines (and
 * optional dashed benchmarks), leaving raw measurement series to render solely
 * as individual disconnected dots.
 */
export function createTrendLinesLayer({
  primarySeriesId,
  benchmarkSeriesId,
  dashedDates,
}: {
  primarySeriesId: string;
  benchmarkSeriesId: string;
  dashedDates?: ReadonlySet<string>;
}): LineCustomSvgLayer<CoachingChartSeries> {
  return function CoachingTrendLinesLayer({
    series,
    lineGenerator,
  }: LineCustomSvgLayerProps<CoachingChartSeries>) {
    const benchmarkSerie = series.find((s) => s.id === benchmarkSeriesId);
    const primarySerie = series.find((s) => s.id === primarySeriesId);

    const benchmarkRuns: Array<{
      startDate: string;
      points: Array<{ x: number; y: number }>;
    }> = [];
    if (benchmarkSerie) {
      let current: {
        startDate: string;
        points: Array<{ x: number; y: number }>;
      } | null = null;
      for (const datum of benchmarkSerie.data) {
        if (isDefinedPosition(datum.data.y, datum.position)) {
          if (!current) {
            current = {
              startDate: datum.data.x,
              points: [{ x: datum.position.x, y: datum.position.y }],
            };
          } else {
            current.points.push({ x: datum.position.x, y: datum.position.y });
          }
        } else if (current) {
          benchmarkRuns.push(current);
          current = null;
        }
      }
      if (current) benchmarkRuns.push(current);
    }

    const primaryDefined: Array<{
      date: string;
      x: number;
      y: number;
      dashed: boolean;
    }> = [];
    if (primarySerie) {
      for (const datum of primarySerie.data) {
        if (isDefinedPosition(datum.data.y, datum.position)) {
          primaryDefined.push({
            date: datum.data.x,
            x: datum.position.x,
            y: datum.position.y,
            dashed: dashedDates?.has(datum.data.x) ?? false,
          });
        }
      }
    }

    const primaryRuns: Array<{
      startDate: string;
      dashed: boolean;
      points: Array<{ x: number; y: number }>;
    }> = [];
    if (primaryDefined.length >= 2) {
      for (const point of primaryDefined) {
        const previous = primaryRuns[primaryRuns.length - 1];
        if (!previous) {
          primaryRuns.push({
            startDate: point.date,
            dashed: point.dashed,
            points: [{ x: point.x, y: point.y }],
          });
        } else if (previous.dashed === point.dashed) {
          previous.points.push({ x: point.x, y: point.y });
        } else {
          // Bridge from the last point of the prior run so solid↔dashed
          // transitions stay continuous without white gaps.
          const bridge = previous.points[previous.points.length - 1]!;
          primaryRuns.push({
            startDate: point.date,
            dashed: point.dashed,
            points: [bridge, { x: point.x, y: point.y }],
          });
        }
      }
    }

    return (
      <g aria-hidden="true">
        {benchmarkSerie &&
          benchmarkRuns.map((run) => {
            if (run.points.length === 1) {
              const pt = run.points[0]!;
              return (
                <circle
                  key={`bench-pt-${run.startDate}`}
                  cx={pt.x}
                  cy={pt.y}
                  r={3}
                  fill="var(--card)"
                  stroke={benchmarkSerie.color}
                  strokeWidth={1.75}
                />
              );
            }
            const d = lineGenerator(run.points);
            return d ? (
              <path
                key={`bench-run-${run.startDate}`}
                d={d}
                fill="none"
                stroke={benchmarkSerie.color}
                strokeWidth={1.75}
                strokeDasharray="4 3"
                strokeOpacity={0.8}
                strokeLinecap="round"
                strokeLinejoin="round"
                data-series={String(benchmarkSerie.id)}
              />
            ) : null;
          })}

        {primarySerie &&
          primaryDefined.length === 1 &&
          (() => {
            const pt = primaryDefined[0]!;
            return (
              <circle
                cx={pt.x}
                cy={pt.y}
                r={4.5}
                fill={pt.dashed ? "var(--card)" : primarySerie.color}
                stroke={primarySerie.color}
                strokeWidth={2}
                strokeDasharray={pt.dashed ? "2 1.5" : undefined}
                data-series={String(primarySerie.id)}
              />
            );
          })()}

        {primarySerie &&
          primaryRuns.map((run) => {
            if (run.points.length < 2) return null;
            const d = lineGenerator(run.points);
            return d ? (
              <path
                key={`primary-run-${run.startDate}-${run.dashed ? "paused" : "active"}`}
                d={d}
                fill="none"
                stroke={primarySerie.color}
                strokeWidth={2.5}
                strokeDasharray={run.dashed ? "5 4" : undefined}
                strokeOpacity={run.dashed ? 0.78 : 1}
                strokeLinecap="round"
                strokeLinejoin="round"
                data-series={String(primarySerie.id)}
                data-segment={run.dashed ? "paused" : "active"}
              />
            ) : null;
          })}
      </g>
    );
  };
}

/**
 * Custom Nivo layer that draws a subtle Sunroom uncertainty ribbon (± kcal)
 * behind the adaptive expenditure line so early/wide estimates read visibly
 * differently from high-confidence estimates.
 */
export function createUncertaintyBandLayer({
  seriesId,
  bandByDate,
}: {
  seriesId: string;
  bandByDate: ReadonlyMap<string, { low: number; high: number }>;
}): LineCustomSvgLayer<CoachingChartSeries> {
  return function CoachingUncertaintyBandLayer({
    series,
    yScale,
  }: LineCustomSvgLayerProps<CoachingChartSeries>) {
    const primarySerie = series.find((s) => s.id === seriesId);
    if (!primarySerie) return null;

    const scaleY = yScale as unknown as (value: number) => number;
    const runs: Array<{
      startDate: string;
      top: Array<{ x: number; y: number }>;
      bottom: Array<{ x: number; y: number }>;
    }> = [];

    let current: {
      startDate: string;
      top: Array<{ x: number; y: number }>;
      bottom: Array<{ x: number; y: number }>;
    } | null = null;

    for (const datum of primarySerie.data) {
      const band = bandByDate.get(datum.data.x);
      if (band && isDefinedPosition(datum.data.y, datum.position)) {
        const yHigh = scaleY(band.high);
        const yLow = scaleY(band.low);
        if (Number.isFinite(yHigh) && Number.isFinite(yLow)) {
          if (!current) {
            current = {
              startDate: datum.data.x,
              top: [{ x: datum.position.x, y: yHigh }],
              bottom: [{ x: datum.position.x, y: yLow }],
            };
          } else {
            current.top.push({ x: datum.position.x, y: yHigh });
            current.bottom.push({ x: datum.position.x, y: yLow });
          }
          continue;
        }
      }
      if (current) {
        runs.push(current);
        current = null;
      }
    }
    if (current) runs.push(current);

    return (
      <g aria-hidden="true" data-uncertainty-band="true">
        {runs.map((run) => {
          if (run.top.length < 2) return null;
          const upper = run.top
            .map((pt, idx) => `${idx === 0 ? "M" : "L"}${pt.x},${pt.y}`)
            .join(" ");
          const lower = [...run.bottom]
            .reverse()
            .map((pt) => `L${pt.x},${pt.y}`)
            .join(" ");
          return (
            <path
              key={`band-${run.startDate}`}
              d={`${upper} ${lower} Z`}
              fill={primarySerie.color}
              fillOpacity={0.12}
              stroke="none"
            />
          );
        })}
      </g>
    );
  };
}

/**
 * Custom Nivo point layer that renders every individual measurement dot
 * (including isolated single days) with a crisp halo, visually distinguishing
 * solid measured dots from hollow estimated/partial markers and fasting
 * diamonds, plus hover highlight rings for the active slice on trend lines.
 */
export function createMeasurementDotsLayer({
  dotSeriesId,
  estimatedDates,
  partialDates,
  fastingDates,
}: {
  dotSeriesId: string;
  estimatedDates?: ReadonlySet<string>;
  partialDates?: ReadonlySet<string>;
  fastingDates?: ReadonlySet<string>;
}): LineCustomSvgLayer<CoachingChartSeries> {
  return function CoachingMeasurementDotsLayer({
    points,
    currentSlice,
  }: LineCustomSvgLayerProps<CoachingChartSeries>) {
    const activePointIds = new Set(
      currentSlice?.points.map((point) => point.id) ?? [],
    );

    const activeLinePoints = points.filter(
      (point) =>
        point.seriesId !== dotSeriesId &&
        activePointIds.has(point.id) &&
        point.data.y != null &&
        Number.isFinite(point.x) &&
        Number.isFinite(point.y),
    );

    const measurementPoints = points.filter(
      (point) =>
        point.seriesId === dotSeriesId &&
        point.data.y != null &&
        Number.isFinite(point.x) &&
        Number.isFinite(point.y),
    );

    return (
      <g aria-hidden="true">
        {activeLinePoints.map((point) => (
          <circle
            key={`hover-${point.id}`}
            cx={point.x}
            cy={point.y}
            r={4.5}
            fill="var(--card)"
            stroke={point.seriesColor}
            strokeWidth={2.25}
          />
        ))}
        {measurementPoints.map((point) => {
          const active = activePointIds.has(point.id);
          const date = String(point.data.x);
          if (fastingDates?.has(date)) {
            const size = active ? 5.5 : 4.25;
            return (
              <path
                key={point.id}
                d={`M${point.x},${point.y - size} L${point.x + size},${point.y} L${point.x},${point.y + size} L${point.x - size},${point.y} Z`}
                fill="var(--info)"
                stroke="var(--card)"
                strokeWidth={1.5}
                data-series={String(point.seriesId)}
                data-measurement-dot="true"
                data-dot-kind="fasting"
              />
            );
          }
          if (partialDates?.has(date)) {
            return (
              <circle
                key={point.id}
                cx={point.x}
                cy={point.y}
                r={active ? 5 : 3.75}
                fill="var(--card)"
                stroke="var(--warning)"
                strokeWidth={2}
                strokeDasharray="2.2 1.5"
                data-series={String(point.seriesId)}
                data-measurement-dot="true"
                data-dot-kind="partial"
              />
            );
          }
          if (estimatedDates?.has(date)) {
            return (
              <circle
                key={point.id}
                cx={point.x}
                cy={point.y}
                r={active ? 5.25 : 4}
                fill="var(--card)"
                stroke={point.seriesColor}
                strokeWidth={2}
                data-series={String(point.seriesId)}
                data-measurement-dot="true"
                data-dot-kind="estimate"
              />
            );
          }
          return (
            <circle
              key={point.id}
              cx={point.x}
              cy={point.y}
              r={active ? 5.25 : 4}
              fill={point.seriesColor}
              stroke="var(--card)"
              strokeWidth={active ? 2 : 1.75}
              data-series={String(point.seriesId)}
              data-measurement-dot="true"
              data-dot-kind="measured"
            />
          );
        })}
      </g>
    );
  };
}

function RingSwatch({
  color,
  dashed = false,
}: {
  color: string;
  dashed?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className="inline-block size-2 shrink-0 rounded-full bg-card"
      style={{
        border: `1.75px ${dashed ? "dashed" : "solid"} ${color}`,
      }}
    />
  );
}

function DiamondSwatch({ color }: { color: string }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block size-2 shrink-0 rotate-45 rounded-[1px]"
      style={{ backgroundColor: color }}
    />
  );
}

function LineSwatch({
  color,
  dashed = false,
}: {
  color: string;
  dashed?: boolean;
}) {
  if (dashed) {
    return (
      <span
        aria-hidden="true"
        className="inline-block h-0 w-3.5 shrink-0 border-t-2 border-dashed"
        style={{ borderColor: color }}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="inline-block h-0.5 w-3.5 shrink-0 rounded-full"
      style={{ backgroundColor: color }}
    />
  );
}

export function WeightTrendChart({
  series,
  unit,
  targetWeightKg,
  hasHistoricalData = false,
}: {
  series: readonly CoachingDailyStateOut[];
  unit: WeightUnit;
  targetWeightKg: number | null;
  hasHistoricalData?: boolean;
}) {
  const {
    lineData,
    rows,
    xTicks,
    yBounds,
    hasBenchmark,
    weighInCount,
    hasAnyWeight,
    dayByDate,
    latestTrendDay,
  } = useMemo(() => {
    const dates = series.map((d) => d.date);
    const byDate = new Map<string, CoachingDailyStateOut>();
    const trendPoints: Array<{ x: string; y: number | null }> = [];
    const scalePoints: Array<{ x: string; y: number | null }> = [];
    const benchmarkPoints: Array<{ x: string; y: number | null }> = [];
    const numericValues: number[] = [];

    let hasBench = false;
    let weighIns = 0;
    let latestTrend: CoachingDailyStateOut | null = null;

    for (const day of series) {
      byDate.set(day.date, day);
      if (day.trendWeightKg != null) latestTrend = day;
      const trend =
        day.trendWeightKg != null
          ? Math.round(kgToUnit(day.trendWeightKg, unit) * 100) / 100
          : null;
      const scale =
        day.scaleWeightKg != null
          ? Math.round(kgToUnit(day.scaleWeightKg, unit) * 100) / 100
          : null;
      const bench =
        day.benchmarks?.trendWeightKg != null
          ? Math.round(kgToUnit(day.benchmarks.trendWeightKg, unit) * 100) / 100
          : null;

      if (trend != null) numericValues.push(trend);
      if (scale != null) {
        numericValues.push(scale);
        weighIns++;
      }
      if (bench != null) {
        numericValues.push(bench);
        hasBench = true;
      }

      trendPoints.push({ x: day.date, y: trend });
      scalePoints.push({ x: day.date, y: scale });
      benchmarkPoints.push({ x: day.date, y: bench });
    }

    if (targetWeightKg != null && numericValues.length > 0) {
      numericValues.push(kgToUnit(targetWeightKg, unit));
    }

    const builtSeries: CoachingChartSeries[] = [
      ...(hasBench
        ? [
            {
              id: IMPORTED_TREND_SERIES_ID,
              color: BENCHMARK_COLOR,
              data: benchmarkPoints,
            },
          ]
        : []),
      {
        id: SCALE_WEIGHT_SERIES_ID,
        color: SCALE_COLOR,
        data: scalePoints,
      },
      {
        id: WEIGHT_TREND_SERIES_ID,
        color: TREND_COLOR,
        data: trendPoints,
      },
    ];

    const tableRows: ChartRowsDatum[] = [...series]
      .reverse()
      .filter(
        (day) =>
          day.trendWeightKg != null ||
          day.scaleWeightKg != null ||
          day.benchmarks?.trendWeightKg != null,
      )
      .map((day) => {
        const parts: string[] = [];
        if (day.scaleWeightKg != null) {
          const src = day.weightSource
            ? WEIGHT_SOURCE_LABELS[day.weightSource]
            : null;
          parts.push(
            `Measured ${formatWeight(day.scaleWeightKg, unit, 1)}${src ? ` (${src})` : ""}`,
          );
        } else {
          parts.push("No weigh-in · Carried trend");
        }
        if (day.benchmarks?.trendWeightKg != null) {
          const delta =
            day.trendWeightKg != null
              ? formatSignedWeightDelta(
                  day.trendWeightKg - day.benchmarks.trendWeightKg,
                  unit,
                  2,
                )
              : null;
          parts.push(
            `Imported ${formatWeight(day.benchmarks.trendWeightKg, unit, 1)}${delta ? ` (Δ ${delta})` : ""}`,
          );
        }
        const primaryKg =
          day.trendWeightKg ??
          day.scaleWeightKg ??
          day.benchmarks?.trendWeightKg ??
          0;
        return {
          key: day.date,
          label: formatCalendarDay(day.date, "dateShort"),
          value: Math.round(kgToUnit(primaryKg, unit) * 100) / 100,
          color: day.trendWeightKg != null ? TREND_COLOR : SCALE_COLOR,
          detail: parts.join(" · "),
        };
      });

    return {
      lineData: builtSeries,
      rows: tableRows,
      xTicks: selectSparseDateTicks(dates, 5),
      yBounds: paddedBounds(numericValues, unit === "lb" ? 4 : 2),
      hasBenchmark: hasBench,
      weighInCount: weighIns,
      hasAnyWeight: numericValues.length > 0,
      dayByDate: byDate,
      latestTrendDay: latestTrend,
    };
  }, [series, targetWeightKg, unit]);

  const layers = useMemo<readonly LineSvgLayer<CoachingChartSeries>[]>(
    () => [
      "grid",
      "markers",
      "axes",
      "crosshair",
      createTrendLinesLayer({
        primarySeriesId: WEIGHT_TREND_SERIES_ID,
        benchmarkSeriesId: IMPORTED_TREND_SERIES_ID,
      }),
      createMeasurementDotsLayer({
        dotSeriesId: SCALE_WEIGHT_SERIES_ID,
      }),
      "slices",
      "mesh",
      "legends",
    ],
    [],
  );

  const targetInUnit =
    targetWeightKg != null ? kgToUnit(targetWeightKg, unit) : null;

  const meta = !hasAnyWeight
    ? "No scale weigh-ins in this window"
    : [
        weighInCount > 0
          ? `${formatCount(weighInCount)} measured ${weighInCount === 1 ? "weigh-in" : "weigh-ins"}`
          : "No new weigh-ins · Carried trend",
        latestTrendDay?.weightVelocityKgPerWeek != null
          ? formatWeightVelocity(latestTrendDay.weightVelocityKgPerWeek, unit)
          : null,
      ]
        .filter(Boolean)
        .join(" · ");

  const chartAriaLabel = !hasAnyWeight
    ? "Weight trend chart: no weigh-ins in this window"
    : `Weight trend chart: ${formatCount(weighInCount)} measured weigh-ins${latestTrendDay?.trendWeightKg != null ? `, latest trend ${formatWeight(latestTrendDay.trendWeightKg, unit, 1)}` : ""}${targetWeightKg != null ? `, target ${formatWeight(targetWeightKg, unit, 1)}` : ""}`;

  return (
    <NivoChartCard
      title="Weight trend"
      meta={meta}
      rows={rows}
      rowsLabel="Daily weight trend and scale weigh-ins"
      formatValue={(value) => `${formatCount(value, 1)} ${unit}`}
      total={null}
      legend={
        hasAnyWeight ? (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <LineSwatch color={TREND_COLOR} />
              Trend estimate
            </span>
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch
                color={SCALE_COLOR}
                className="size-2 rounded-full"
              />
              Measured weigh-in
            </span>
            {hasBenchmark && (
              <span className="inline-flex items-center gap-1.5">
                <LineSwatch color={BENCHMARK_COLOR} dashed />
                Imported benchmark
              </span>
            )}
            {targetInUnit != null && (
              <span className="font-mono tabular-nums">
                Target {formatWeight(targetWeightKg, unit, 1)}
              </span>
            )}
          </p>
        ) : null
      }
    >
      {!hasAnyWeight ? (
        <EmptyState
          size="page"
          icon={WeightIcon}
          description={
            hasHistoricalData
              ? "Scale readings sync from Apple Health or imported history. Missing days stay blank."
              : "Scale readings sync from Apple Health. Missing days stay blank."
          }
          className="min-h-56 justify-center"
        >
          No weight readings in this window
        </EmptyState>
      ) : (
        <figure
          aria-label={chartAriaLabel}
          className="h-[232px] min-w-0 sm:h-[260px]"
        >
          <ResponsiveLine
            {...nivoMotion}
            data={lineData}
            curve="monotoneX"
            layers={layers}
            margin={{ top: 16, right: 24, bottom: 32, left: 50 }}
            xScale={{ type: "point" }}
            yScale={{
              type: "linear",
              min: yBounds.min,
              max: yBounds.max,
              stacked: false,
            }}
            colors={(datum) => datum.color}
            enablePoints={false}
            enableGridX={false}
            enableGridY
            gridYValues={4}
            useMesh
            enableSlices="x"
            axisBottom={{
              tickSize: 0,
              tickPadding: 10,
              tickValues: xTicks,
              format: (value) => formatCalendarDay(String(value), "monthDay"),
            }}
            axisLeft={{
              tickSize: 0,
              tickPadding: 8,
              tickValues: 4,
              format: (value) => formatCount(Number(value), 1),
            }}
            markers={
              targetInUnit != null
                ? [
                    {
                      axis: "y",
                      value: targetInUnit,
                      lineStyle: {
                        stroke: "var(--muted-foreground)",
                        strokeWidth: 1,
                        strokeDasharray: "4 4",
                      },
                      legend: `Target ${formatWeight(targetWeightKg, unit, 1)}`,
                      legendPosition: "top-left",
                      textStyle: {
                        fill: "var(--muted-foreground)",
                        fontSize: 11,
                        fontFamily: "var(--font-mono)",
                      },
                    },
                  ]
                : undefined
            }
            sliceTooltip={({ slice }) => {
              const rawDate = String(slice.points[0]?.data.x ?? "");
              const day = dayByDate.get(rawDate);
              return (
                <ChartTooltip>
                  <div className="mb-1 font-medium">
                    {formatCalendarDay(rawDate, "dateShort")}
                  </div>
                  {slice.points.map((point) => (
                    <div key={point.id} className="flex items-center gap-2">
                      {point.seriesId === SCALE_WEIGHT_SERIES_ID ? (
                        <ChartSwatch
                          color={point.seriesColor}
                          className="size-2 rounded-full"
                        />
                      ) : (
                        <LineSwatch
                          color={point.seriesColor}
                          dashed={point.seriesId === IMPORTED_TREND_SERIES_ID}
                        />
                      )}
                      <span>
                        {point.seriesId === SCALE_WEIGHT_SERIES_ID
                          ? "Measured scale"
                          : point.seriesId === WEIGHT_TREND_SERIES_ID
                            ? "Trend estimate"
                            : String(point.seriesId)}
                      </span>
                      <strong className="ml-auto pl-3">
                        {formatCount(Number(point.data.y), 1)} {unit}
                      </strong>
                    </div>
                  ))}
                  {day && (
                    <div className="mt-1 border-t border-border pt-1 text-2xs text-muted-foreground">
                      {day.scaleWeightKg != null
                        ? day.weightSource
                          ? WEIGHT_SOURCE_LABELS[day.weightSource]
                          : "Measured reading"
                        : "No weigh-in · Carried trend"}
                      {day.weightVelocityKgPerWeek != null
                        ? ` · ${formatWeightVelocity(day.weightVelocityKgPerWeek, unit)}`
                        : ""}
                    </div>
                  )}
                </ChartTooltip>
              );
            }}
            theme={nivoChartTheme}
          />
        </figure>
      )}
    </NivoChartCard>
  );
}

export function ExpenditureIntakeChart({
  series,
  activeTargetKcal,
  latestState,
}: {
  series: readonly CoachingDailyStateOut[];
  activeTargetKcal: number | null;
  latestState: CoachingDailyStateOut | null;
}) {
  const {
    lineData,
    rows,
    xTicks,
    yBounds,
    hasBenchmark,
    hasAnyEnergy,
    validIntakeDays,
    estimatedDaysCount,
    partialDaysCount,
    fastingDaysCount,
    heldDates,
    estimatedDates,
    partialDates,
    fastingDates,
    uncertaintyBandByDate,
    hasUncertaintyBand,
    dayByDate,
  } = useMemo(() => {
    const dates = series.map((d) => d.date);
    const byDate = new Map<string, CoachingDailyStateOut>();
    const expenditurePoints: Array<{ x: string; y: number | null }> = [];
    const intakePoints: Array<{ x: string; y: number | null }> = [];
    const benchmarkPoints: Array<{ x: string; y: number | null }> = [];
    const numericValues: number[] = [];
    const pausedDateSet = new Set<string>();
    const estimatedDateSet = new Set<string>();
    const partialDateSet = new Set<string>();
    const fastingDateSet = new Set<string>();
    const bandMap = new Map<string, { low: number; high: number }>();

    let hasBench = false;
    let validDays = 0;

    for (const day of series) {
      byDate.set(day.date, day);
      const exp =
        day.expenditureKcal != null ? Math.round(day.expenditureKcal) : null;
      const isComplete =
        day.dayCompleteness === "complete" && day.intakeKcal != null;
      const isFasting = day.dayCompleteness === "fasting";
      const isPartialOrUncertain =
        (day.dayCompleteness === "partial" ||
          day.dayCompleteness === "uncertain") &&
        day.intakeKcal != null;

      let intake: number | null = null;
      if (isComplete) {
        intake = Math.round(day.intakeKcal!);
        validDays++;
        if (day.hasEstimates) estimatedDateSet.add(day.date);
      } else if (isFasting) {
        intake = 0;
        validDays++;
        fastingDateSet.add(day.date);
      } else if (isPartialOrUncertain) {
        intake = Math.round(day.intakeKcal!);
        partialDateSet.add(day.date);
      }

      const bench =
        day.benchmarks?.expenditureKcal != null
          ? Math.round(day.benchmarks.expenditureKcal)
          : null;

      if (exp != null) {
        numericValues.push(exp);
        if (
          day.expenditureUncertaintyKcal != null &&
          day.expenditureUncertaintyKcal > 0
        ) {
          const unc = Math.min(day.expenditureUncertaintyKcal, 600);
          const low = Math.max(0, Math.round(exp - unc));
          const high = Math.round(exp + unc);
          bandMap.set(day.date, { low, high });
          numericValues.push(low, high);
        }
      }
      if (intake != null) {
        numericValues.push(intake);
      }
      if (bench != null) {
        numericValues.push(bench);
        hasBench = true;
      }
      if (day.isHeld) pausedDateSet.add(day.date);

      expenditurePoints.push({ x: day.date, y: exp });
      intakePoints.push({ x: day.date, y: intake });
      benchmarkPoints.push({ x: day.date, y: bench });
    }

    if (activeTargetKcal != null && numericValues.length > 0) {
      numericValues.push(activeTargetKcal);
    }

    const builtSeries: CoachingChartSeries[] = [
      ...(hasBench
        ? [
            {
              id: IMPORTED_EXPENDITURE_SERIES_ID,
              color: BENCHMARK_COLOR,
              data: benchmarkPoints,
            },
          ]
        : []),
      {
        id: LOGGED_INTAKE_SERIES_ID,
        color: INTAKE_COLOR,
        data: intakePoints,
      },
      {
        id: EXPENDITURE_SERIES_ID,
        color: TREND_COLOR,
        data: expenditurePoints,
      },
    ];

    const tableRows: ChartRowsDatum[] = [...series]
      .reverse()
      .filter(
        (day) =>
          day.expenditureKcal != null ||
          day.intakeKcal != null ||
          day.benchmarks?.expenditureKcal != null ||
          day.dayCompleteness !== "untracked",
      )
      .map((day) => {
        const parts: string[] = [];
        if (day.intakeKcal != null) {
          const src = day.intakeSource
            ? INTAKE_SOURCE_LABELS[day.intakeSource]
            : null;
          const quality =
            day.dayCompleteness === "complete"
              ? day.hasEstimates
                ? "Includes estimates"
                : "Measured"
              : COMPLETENESS_LABELS[day.dayCompleteness];
          parts.push(
            `Intake ${formatKcal(day.intakeKcal)} (${quality}${src ? ` · ${src}` : ""})`,
          );
        } else {
          parts.push(COMPLETENESS_LABELS[day.dayCompleteness]);
        }
        if (day.expenditureUncertaintyKcal != null) {
          parts.push(
            `±${formatCount(Math.round(day.expenditureUncertaintyKcal))} kcal`,
          );
        }
        if (day.isHeld && day.holdReason) {
          parts.push(`Paused: ${HOLD_REASON_LABELS[day.holdReason]}`);
        } else {
          parts.push(CONFIDENCE_LABELS[day.confidence]);
        }
        if (day.benchmarks?.expenditureKcal != null) {
          parts.push(`Imported ${formatKcal(day.benchmarks.expenditureKcal)}`);
        }
        return {
          key: day.date,
          label: formatCalendarDay(day.date, "dateShort"),
          value: Math.round(
            day.expenditureKcal ??
              day.intakeKcal ??
              day.benchmarks?.expenditureKcal ??
              0,
          ),
          color: day.expenditureKcal != null ? TREND_COLOR : INTAKE_COLOR,
          pattern: day.isHeld ? "hatch" : day.hasEstimates ? "dots" : undefined,
          detail: parts.join(" · "),
        };
      });

    return {
      lineData: builtSeries,
      rows: tableRows,
      xTicks: selectSparseDateTicks(dates, 5),
      yBounds: paddedBounds(numericValues, 400, 0.14),
      hasBenchmark: hasBench,
      hasAnyEnergy: numericValues.length > 0,
      validIntakeDays: validDays,
      estimatedDaysCount: estimatedDateSet.size,
      partialDaysCount: partialDateSet.size,
      fastingDaysCount: fastingDateSet.size,
      heldDates: pausedDateSet,
      estimatedDates: estimatedDateSet,
      partialDates: partialDateSet,
      fastingDates: fastingDateSet,
      uncertaintyBandByDate: bandMap,
      hasUncertaintyBand: bandMap.size >= 2,
      dayByDate: byDate,
    };
  }, [activeTargetKcal, series]);

  const layers = useMemo<readonly LineSvgLayer<CoachingChartSeries>[]>(
    () => [
      "grid",
      "markers",
      "axes",
      "crosshair",
      createUncertaintyBandLayer({
        seriesId: EXPENDITURE_SERIES_ID,
        bandByDate: uncertaintyBandByDate,
      }),
      createTrendLinesLayer({
        primarySeriesId: EXPENDITURE_SERIES_ID,
        benchmarkSeriesId: IMPORTED_EXPENDITURE_SERIES_ID,
        dashedDates: heldDates,
      }),
      createMeasurementDotsLayer({
        dotSeriesId: LOGGED_INTAKE_SERIES_ID,
        estimatedDates,
        partialDates,
        fastingDates,
      }),
      "slices",
      "mesh",
      "legends",
    ],
    [
      estimatedDates,
      fastingDates,
      heldDates,
      partialDates,
      uncertaintyBandByDate,
    ],
  );

  const metaContent =
    latestState?.expenditureKcal != null ? (
      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
        {latestState.isHeld && latestState.holdReason && (
          <Badge variant="warning" size="xs">
            <PausedIcon className="size-2.5" />
            Paused · {HOLD_REASON_LABELS[latestState.holdReason]}
          </Badge>
        )}
        <Badge
          variant={confidenceBadgeVariant(latestState.confidence)}
          size="xs"
          title={CONFIDENCE_DETAILS[latestState.confidence]}
        >
          {CONFIDENCE_LABELS[latestState.confidence]}
        </Badge>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {latestState.expenditureUncertaintyKcal != null
            ? `±${formatCount(Math.round(latestState.expenditureUncertaintyKcal))} kcal · `
            : ""}
          {formatCount(validIntakeDays)} valid{" "}
          {validIntakeDays === 1 ? "day" : "days"}
        </span>
      </div>
    ) : (
      "Needs 7+ days of intake and weigh-ins"
    );

  const chartAriaLabel = !hasAnyEnergy
    ? "Adaptive expenditure and logged intake chart: no data in this window"
    : `Adaptive expenditure and logged intake chart: ${latestState?.expenditureKcal != null ? `latest expenditure ${formatKcal(latestState.expenditureKcal)}` : "no expenditure estimate yet"}, ${latestState ? CONFIDENCE_LABELS[latestState.confidence] : "no estimate"}${latestState?.expenditureKcal != null && latestState.isHeld && latestState.holdReason ? `, paused because ${HOLD_REASON_LABELS[latestState.holdReason]}` : ""}, ${formatCount(validIntakeDays)} valid logged days`;

  return (
    <NivoChartCard
      title="Adaptive expenditure & intake"
      meta={metaContent}
      rows={rows}
      rowsLabel="Daily adaptive expenditure and logged intake"
      formatValue={(value) => formatKcal(value)}
      total={null}
      legend={
        hasAnyEnergy ? (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <LineSwatch
                color={TREND_COLOR}
                dashed={Boolean(latestState?.isHeld)}
              />
              {latestState?.isHeld
                ? "Expenditure (paused)"
                : hasUncertaintyBand
                  ? "Expenditure (± band)"
                  : "Adaptive expenditure"}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch
                color={INTAKE_COLOR}
                className="size-2 rounded-full"
              />
              Measured intake
            </span>
            {estimatedDaysCount > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <RingSwatch color={INTAKE_COLOR} />
                Includes estimates
              </span>
            )}
            {partialDaysCount > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <RingSwatch color="var(--warning)" dashed />
                Partial / uncertain
              </span>
            )}
            {activeTargetKcal != null && (
              <span className="inline-flex items-center gap-1.5">
                <LineSwatch color="var(--muted-foreground)" dashed />
                Current weekly average {formatKcal(activeTargetKcal)}
              </span>
            )}
            {fastingDaysCount > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <DiamondSwatch color="var(--info)" />
                Fasting (0 kcal)
              </span>
            )}
            {hasBenchmark && (
              <span className="inline-flex items-center gap-1.5">
                <LineSwatch color={BENCHMARK_COLOR} dashed />
                Imported benchmark
              </span>
            )}
            {heldDates.size > 0 && !latestState?.isHeld && (
              <span className="inline-flex items-center gap-1.5">
                <LineSwatch color={TREND_COLOR} dashed />
                Paused days
              </span>
            )}
          </p>
        ) : null
      }
    >
      {latestState?.expenditureKcal != null &&
        latestState.isHeld &&
        latestState.holdReason && (
          <p className="mb-2 flex items-start gap-1.5 rounded-well bg-warning-surface px-2.5 py-1.5 text-xs text-warning-ink">
            <PausedIcon
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0"
            />
            <span>{HOLD_REASON_DETAILS[latestState.holdReason]}</span>
          </p>
        )}
      {!hasAnyEnergy ? (
        <EmptyState
          size="page"
          icon={CaloriesIcon}
          description="Adaptive expenditure updates once logged intake and weigh-ins span 7+ days. Untracked days stay blank and are never counted as 0 kcal."
          className="min-h-56 justify-center"
        >
          No expenditure or intake history yet
        </EmptyState>
      ) : (
        <figure
          aria-label={chartAriaLabel}
          className="h-[232px] min-w-0 sm:h-[260px]"
        >
          <ResponsiveLine
            {...nivoMotion}
            data={lineData}
            curve="monotoneX"
            layers={layers}
            margin={{ top: 16, right: 24, bottom: 32, left: 54 }}
            xScale={{ type: "point" }}
            yScale={{
              type: "linear",
              min: Math.max(0, yBounds.min),
              max: yBounds.max,
              stacked: false,
            }}
            colors={(datum) => datum.color}
            enablePoints={false}
            enableGridX={false}
            enableGridY
            gridYValues={4}
            useMesh
            enableSlices="x"
            axisBottom={{
              tickSize: 0,
              tickPadding: 10,
              tickValues: xTicks,
              format: (value) => formatCalendarDay(String(value), "monthDay"),
            }}
            axisLeft={{
              tickSize: 0,
              tickPadding: 8,
              tickValues: 4,
              format: (value) => formatCount(Number(value), 0),
            }}
            markers={
              activeTargetKcal != null
                ? [
                    {
                      axis: "y",
                      value: activeTargetKcal,
                      lineStyle: {
                        stroke: "var(--muted-foreground)",
                        strokeWidth: 1,
                        strokeDasharray: "4 4",
                      },
                    },
                  ]
                : undefined
            }
            sliceTooltip={({ slice }) => {
              const rawDate = String(slice.points[0]?.data.x ?? "");
              const day = dayByDate.get(rawDate);
              return (
                <ChartTooltip>
                  <div className="mb-1 font-medium">
                    {formatCalendarDay(rawDate, "dateShort")}
                  </div>
                  {slice.points.map((point) => {
                    const isIntake = point.seriesId === LOGGED_INTAKE_SERIES_ID;
                    const isEst = isIntake && estimatedDates.has(rawDate);
                    const isPartial = isIntake && partialDates.has(rawDate);
                    const isFasting = isIntake && fastingDates.has(rawDate);
                    const label = isIntake
                      ? isFasting
                        ? "Fasting"
                        : isPartial
                          ? `${COMPLETENESS_LABELS[day?.dayCompleteness ?? "partial"]} intake`
                          : isEst
                            ? "Intake (est.)"
                            : "Measured intake"
                      : point.seriesId === EXPENDITURE_SERIES_ID
                        ? day?.isHeld
                          ? "Expenditure (paused)"
                          : "Expenditure estimate"
                        : String(point.seriesId);
                    return (
                      <div key={point.id} className="flex items-center gap-2">
                        {isIntake ? (
                          isFasting ? (
                            <DiamondSwatch color="var(--info)" />
                          ) : isPartial ? (
                            <RingSwatch color="var(--warning)" dashed />
                          ) : isEst ? (
                            <RingSwatch color={point.seriesColor} />
                          ) : (
                            <ChartSwatch
                              color={point.seriesColor}
                              className="size-2 rounded-full"
                            />
                          )
                        ) : (
                          <LineSwatch
                            color={point.seriesColor}
                            dashed={
                              point.seriesId ===
                                IMPORTED_EXPENDITURE_SERIES_ID ||
                              (point.seriesId === EXPENDITURE_SERIES_ID &&
                                Boolean(day?.isHeld))
                            }
                          />
                        )}
                        <span>{label}</span>
                        <strong className="ml-auto pl-3">
                          {formatKcal(Number(point.data.y))}
                        </strong>
                      </div>
                    );
                  })}
                  {day && (
                    <div className="mt-1 border-t border-border pt-1 text-2xs text-muted-foreground">
                      {COMPLETENESS_LABELS[day.dayCompleteness]}
                      {day.expenditureUncertaintyKcal != null
                        ? ` · ±${formatCount(Math.round(day.expenditureUncertaintyKcal))} kcal`
                        : ""}
                      {day.isHeld && day.holdReason
                        ? ` · Paused (${HOLD_REASON_LABELS[day.holdReason]})`
                        : ` · ${CONFIDENCE_LABELS[day.confidence]}`}
                    </div>
                  )}
                </ChartTooltip>
              );
            }}
            theme={nivoChartTheme}
          />
        </figure>
      )}
    </NivoChartCard>
  );
}
