import type {
  CoachingDailyStateOut,
  CoachingOverviewOut,
  CoachingUpdateBreakdown,
  CoachingProjectedPoint,
} from "@cubby/schemas/coaching";
import type {
  LineCustomSvgLayer,
  LineCustomSvgLayerProps,
  LineSvgLayer,
} from "@nivo/line";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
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
import { Disclosure } from "~/ui/surfaces/disclosure";

import {
  COMPLETENESS_LABELS,
  CONFIDENCE_DETAILS,
  CONFIDENCE_LABELS,
  EXPENDITURE_STATUS_LABELS,
  HOLD_REASON_LABELS,
  INTAKE_SOURCE_LABELS,
  WEIGHT_SOURCE_LABELS,
  type WeightUnit,
  confidenceBadgeVariant,
  formatKcal,
  formatResumeCriterion,
  formatSignedWeightDelta,
  formatWeight,
  formatWeightVelocity,
  kgToUnit,
} from "./coaching-model";

const TREND_COLOR = "var(--chart-1)";
const SCALE_COLOR = "var(--chart-4)";
const INTAKE_COLOR = "var(--chart-3)";
const MUTED_LINE_COLOR = "var(--muted-foreground)";
const GOAL_PACE_SERIES_ID = "Configured goal pace";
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
  dotted = false,
  dashedColor,
}: {
  primarySeriesId: string;
  benchmarkSeriesId?: string;
  dashedDates?: ReadonlySet<string>;
  dotted?: boolean;
  dashedColor?: string;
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
                  data-series={String(benchmarkSerie.id)}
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
          primaryRuns.map((run) => {
            const color = run.dashed
              ? (dashedColor ?? primarySerie.color)
              : primarySerie.color;
            if (run.points.length === 1) {
              const pt = run.points[0]!;
              return (
                <circle
                  key={run.startDate}
                  cx={pt.x}
                  cy={pt.y}
                  r={3.5}
                  fill={run.dashed ? "var(--card)" : color}
                  stroke={color}
                  strokeWidth={1.75}
                  strokeDasharray={run.dashed ? "2 1.5" : undefined}
                  data-series={String(primarySerie.id)}
                />
              );
            }
            const d = lineGenerator(run.points);
            return d ? (
              <path
                key={`primary-run-${run.startDate}-${run.dashed ? "paused" : "active"}`}
                d={d}
                fill="none"
                stroke={color}
                strokeWidth={dotted ? 1.75 : 2.5}
                strokeDasharray={
                  dotted ? "1 4" : run.dashed ? "5 4" : undefined
                }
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
          if (run.top.length === 1) {
            return (
              <line
                key={run.startDate}
                x1={run.top[0]!.x}
                x2={run.top[0]!.x}
                y1={run.top[0]!.y}
                y2={run.bottom[0]!.y}
                stroke={primarySerie.color}
                strokeOpacity={0.2}
                strokeWidth={5}
              />
            );
          }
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
  dotted = false,
}: {
  color: string;
  dashed?: boolean;
  dotted?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className="inline-block w-3.5 shrink-0 border-t-2"
      style={{
        borderColor: color,
        borderTopStyle: dotted ? "dotted" : dashed ? "dashed" : "solid",
      }}
    />
  );
}

export function WeightTrendChart({
  series,
  unit,
  targetWeightKg,
  hasHistoricalData = false,
  projectedWeightPoints,
}: {
  series: readonly CoachingDailyStateOut[];
  unit: WeightUnit;
  targetWeightKg: number | null;
  hasHistoricalData?: boolean;
  projectedWeightPoints: readonly CoachingProjectedPoint[];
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
    carriedDates,
    hasProjection,
    hasSolidTrend,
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
    let lastWeighIn: string | null = null;
    const carried = new Set<string>();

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

      if (scale != null) lastWeighIn = day.date;
      if (trend != null) {
        numericValues.push(trend);
        if (lastWeighIn == null || day.date > shiftPlainDate(lastWeighIn, 2)) {
          carried.add(day.date);
        }
      }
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

    const anchor = trendPoints.findLast((point) => point.y != null);
    const futurePoints = projectedWeightPoints
      .filter((point) => anchor && point.date > anchor.x)
      .map((point) => ({
        x: point.date,
        y: kgToUnit(point.projectedWeightKg, unit),
      }));
    const hasProjection = anchor != null && futurePoints.length > 0;
    const projection = hasProjection ? [anchor, ...futurePoints] : [];
    for (const point of futurePoints) numericValues.push(point.y);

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
      ...(hasProjection
        ? [{ id: GOAL_PACE_SERIES_ID, color: TREND_COLOR, data: projection }]
        : []),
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
        } else if (day.trendWeightKg != null) {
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
      xTicks: selectSparseDateTicks(
        [...dates, ...futurePoints.map((point) => point.x)],
        4,
      ),
      yBounds: paddedBounds(numericValues, unit === "lb" ? 4 : 2),
      hasBenchmark: hasBench,
      weighInCount: weighIns,
      hasAnyWeight: numericValues.length > 0,
      dayByDate: byDate,
      latestTrendDay: latestTrend,
      carriedDates: carried,
      hasProjection,
      hasSolidTrend: trendPoints.some(
        (point) => point.y != null && !carried.has(point.x),
      ),
    };
  }, [projectedWeightPoints, series, targetWeightKg, unit]);

  const layers = useMemo<readonly LineSvgLayer<CoachingChartSeries>[]>(
    () => [
      "grid",
      "markers",
      "axes",
      "crosshair",
      createTrendLinesLayer({
        primarySeriesId: WEIGHT_TREND_SERIES_ID,
        benchmarkSeriesId: IMPORTED_TREND_SERIES_ID,
        dashedDates: carriedDates,
      }),
      createTrendLinesLayer({
        primarySeriesId: GOAL_PACE_SERIES_ID,
        dotted: true,
      }),
      createMeasurementDotsLayer({
        dotSeriesId: SCALE_WEIGHT_SERIES_ID,
      }),
      "slices",
      "mesh",
      "legends",
    ],
    [carriedDates],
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
            {hasSolidTrend && (
              <span className="inline-flex items-center gap-1.5">
                <LineSwatch color={TREND_COLOR} />
                Trend estimate
              </span>
            )}
            {weighInCount > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <ChartSwatch
                  color={SCALE_COLOR}
                  className="size-2 rounded-full"
                />
                Measured weigh-in
              </span>
            )}
            {carriedDates.size > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <LineSwatch color={TREND_COLOR} dashed />
                Carried trend
              </span>
            )}
            {hasProjection && (
              <span className="inline-flex items-center gap-1.5">
                <LineSwatch color={TREND_COLOR} dotted />
                {GOAL_PACE_SERIES_ID}
              </span>
            )}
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
                  {slice.points
                    .filter(
                      (point) =>
                        point.seriesId !== GOAL_PACE_SERIES_ID ||
                        rawDate !== latestTrendDay?.date,
                    )
                    .map((point) => (
                      <div key={point.id} className="flex items-center gap-2">
                        {point.seriesId === SCALE_WEIGHT_SERIES_ID ? (
                          <ChartSwatch
                            color={point.seriesColor}
                            className="size-2 rounded-full"
                          />
                        ) : (
                          <LineSwatch
                            color={point.seriesColor}
                            dotted={point.seriesId === GOAL_PACE_SERIES_ID}
                            dashed={
                              point.seriesId === IMPORTED_TREND_SERIES_ID ||
                              (point.seriesId === WEIGHT_TREND_SERIES_ID &&
                                carriedDates.has(rawDate))
                            }
                          />
                        )}
                        <span>
                          {point.seriesId === SCALE_WEIGHT_SERIES_ID
                            ? "Measured scale"
                            : point.seriesId === WEIGHT_TREND_SERIES_ID
                              ? carriedDates.has(rawDate)
                                ? "Carried trend"
                                : "Trend estimate"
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
                        : day.trendWeightKg != null
                          ? "No weigh-in · Carried trend"
                          : "No weigh-in"}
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

type ExpenditureOverview = Pick<
  CoachingOverviewOut,
  | "series"
  | "latestState"
  | "expenditureStatus"
  | "lastExpenditureUpdateDate"
  | "resumeCriteria"
  | "latestUpdateBreakdown"
>;

export function ResumeProgress({
  overview,
}: {
  overview: Pick<
    ExpenditureOverview,
    "resumeCriteria" | "lastExpenditureUpdateDate"
  >;
}) {
  const unmet = overview.resumeCriteria.filter(
    (criterion) => !criterion.satisfied,
  );
  const lastUpdate = overview.lastExpenditureUpdateDate;
  return (
    <div className="space-y-1">
      {unmet.length > 0 && (
        <ul className="space-y-0.5">
          {unmet.map((criterion) => (
            <li key={criterion.code}>{formatResumeCriterion(criterion)}</li>
          ))}
        </ul>
      )}
      <p>
        {lastUpdate
          ? `Last actual update: ${formatCalendarDay(lastUpdate, "monthDay")}`
          : "No adaptive update yet — showing starting baseline"}
      </p>
    </div>
  );
}

function ExpenditureUpdateExplanation({
  update,
  unit,
  held,
}: {
  update: CoachingUpdateBreakdown;
  unit: WeightUnit;
  held: boolean;
}) {
  const date = formatCalendarDay(update.date, "monthDay");
  const weightChange = formatWeight(
    Math.abs(update.trendWeightDeltaKg),
    unit,
    2,
  );
  const movement =
    update.trendWeightDeltaKg === 0
      ? "held steady"
      : `moved ${update.trendWeightDeltaKg < 0 ? "down" : "up"} by ${weightChange}`;
  const step = update.appliedDeltaKcal;
  const stepSize =
    Math.abs(step) < 1 ? "less than 1 kcal" : formatKcal(Math.abs(step));
  const adjustment =
    step === 0
      ? "held its smoothed estimate steady"
      : `${step < 0 ? "lowered" : "raised"} its smoothed estimate by ${stepSize}/day`;
  const kcalPerDay = (value: number) => `${formatCount(value, 1)} kcal/day`;

  return (
    <Disclosure
      summary="Why did this change?"
      className="mt-2 border-t border-border pt-2 text-sm text-foreground-secondary"
    >
      <p>
        {held && (
          <span className="block font-medium">
            Last actual update on {date}
          </span>
        )}
        On {date}, complete or fasting days averaged{" "}
        {formatKcal(update.meanValidIntakeKcal)}/day and trend weight {movement}{" "}
        over {update.windowDays} days. That pointed to about{" "}
        {formatKcal(update.observedTdeeKcal)}/day in expenditure. Cubby{" "}
        {adjustment}.
      </p>
      <Disclosure
        summary={<span className="text-xs">Update arithmetic</span>}
        trace
        className="mt-2 text-xs"
      >
        <dl className="mt-1 space-y-1">
          <div>
            <dt className="font-medium">Mean intake</dt>
            <dd>
              {kcalPerDay(update.meanValidIntakeKcal)} across{" "}
              {update.validIntakeDays} days
            </dd>
          </div>
          <div>
            <dt className="font-medium">
              Trend weight change → implied daily storage
            </dt>
            <dd>
              {formatWeight(update.trendWeightStartKg, unit, 4)} →{" "}
              {formatWeight(update.trendWeightEndKg, unit, 4)} (
              {formatSignedWeightDelta(update.trendWeightDeltaKg, unit, 4)}) ·{" "}
              {kcalPerDay(update.impliedDailyStorageKcal)}
            </dd>
          </div>
          <div>
            <dt className="font-medium">Observed energy balance</dt>
            <dd>
              Mean intake minus daily storage ={" "}
              {kcalPerDay(update.observedTdeeKcal)}
            </dd>
          </div>
          <div>
            <dt className="font-medium">Smoothed step (gain)</dt>
            <dd>
              {kcalPerDay(update.previousExpenditureKcal)} →{" "}
              {kcalPerDay(update.nextExpenditureKcal)} (
              {formatCount(update.appliedDeltaKcal, 1)} kcal/day · gain{" "}
              {formatCount(update.kalmanGain, 4)})
            </dd>
          </div>
        </dl>
        {update.innovationClipped && (
          <p className="mt-1">
            Cubby damped a large jump in the observed estimate.
          </p>
        )}
      </Disclosure>
    </Disclosure>
  );
}

export function ExpenditureIntakeChart({
  overview,
  unit,
  activeTargetKcal,
}: {
  overview: ExpenditureOverview;
  unit: WeightUnit;
  activeTargetKcal: number | null;
}) {
  const { series, latestState, expenditureStatus, lastExpenditureUpdateDate } =
    overview;
  const {
    lineData,
    rows,
    xTicks,
    yBounds,
    hasBenchmark,
    hasAnyEnergy,
    validIntakeDays,
    measuredDaysCount,
    expenditureStatuses,
    updateDateByHeldDay,
    estimatedDaysCount,
    partialDaysCount,
    fastingDaysCount,
    dashedDates,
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
    const dashedDateSet = new Set<string>();
    const statuses = new Set<CoachingDailyStateOut["expenditureStatus"]>();
    const heldUpdateDates = new Map<string, string>();
    let actualUpdateDate: string | null = null;
    let measuredDays = 0;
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
        day.dayCompleteness === "complete" &&
        day.intakeKcal != null &&
        day.intakeKcal > 0;
      const isFasting = day.dayCompleteness === "fasting";
      const isPartialOrUncertain =
        (day.dayCompleteness === "partial" ||
          day.dayCompleteness === "uncertain") &&
        day.intakeKcal != null &&
        day.intakeKcal > 0;

      let intake: number | null = null;
      if (isComplete) {
        intake = Math.round(day.intakeKcal!);
        validDays++;
        if (day.hasEstimates) estimatedDateSet.add(day.date);
        else measuredDays++;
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

      actualUpdateDate = day.updateBreakdown?.date ?? actualUpdateDate;
      if (lastExpenditureUpdateDate && lastExpenditureUpdateDate <= day.date) {
        actualUpdateDate = lastExpenditureUpdateDate;
      }
      if (exp != null) {
        numericValues.push(exp);
        statuses.add(day.expenditureStatus);
        if (day.expenditureStatus !== "active") {
          dashedDateSet.add(day.date);
        }
        if (day.expenditureStatus === "held" && actualUpdateDate) {
          heldUpdateDates.set(day.date, actualUpdateDate);
        }
        if (
          day.expenditureStatus === "active" &&
          day.expenditureUncertaintyKcal != null &&
          day.expenditureUncertaintyKcal > 0
        ) {
          const unc = day.expenditureUncertaintyKcal;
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

    const tableRows: ChartRowsDatum[] = series
      .flatMap<ChartRowsDatum>((day, index) => {
        const intake = intakePoints[index]!.y;
        const benchmark = benchmarkPoints[index]!.y;
        const value = expenditurePoints[index]!.y ?? intake ?? benchmark;
        if (value == null) return [];
        const parts: string[] = [];
        if (intake != null) {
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
            `Intake ${formatKcal(intake)} (${quality}${src ? ` · ${src}` : ""})`,
          );
        } else {
          parts.push(COMPLETENESS_LABELS[day.dayCompleteness]);
        }
        if (day.expenditureKcal != null) {
          parts.push(EXPENDITURE_STATUS_LABELS[day.expenditureStatus]);
          if (
            day.expenditureStatus === "active" &&
            day.expenditureUncertaintyKcal != null
          ) {
            parts.push(
              `Heuristic uncertainty ±${formatKcal(day.expenditureUncertaintyKcal)}`,
              CONFIDENCE_LABELS[day.confidence],
            );
          }
          const updated = heldUpdateDates.get(day.date);
          if (updated)
            parts.push(
              `Last updated ${formatCalendarDay(updated, "monthDay")}`,
            );
        }
        if (benchmark != null) parts.push(`Imported ${formatKcal(benchmark)}`);
        return [
          {
            key: day.date,
            label: formatCalendarDay(day.date, "dateShort"),
            value,
            color: day.expenditureKcal != null ? TREND_COLOR : INTAKE_COLOR,
            pattern: dashedDateSet.has(day.date)
              ? "hatch"
              : day.hasEstimates
                ? "dots"
                : undefined,
            detail: parts.join(" · "),
          },
        ];
      })
      .reverse();

    return {
      lineData: builtSeries,
      rows: tableRows,
      xTicks: selectSparseDateTicks(dates, 4),
      yBounds: paddedBounds(numericValues, 400, 0.14),
      hasBenchmark: hasBench,
      hasAnyEnergy: numericValues.length > 0,
      validIntakeDays: validDays,
      estimatedDaysCount: estimatedDateSet.size,
      partialDaysCount: partialDateSet.size,
      fastingDaysCount: fastingDateSet.size,
      dashedDates: dashedDateSet,
      measuredDaysCount: measuredDays,
      expenditureStatuses: statuses,
      updateDateByHeldDay: heldUpdateDates,
      estimatedDates: estimatedDateSet,
      partialDates: partialDateSet,
      fastingDates: fastingDateSet,
      uncertaintyBandByDate: bandMap,
      hasUncertaintyBand: bandMap.size > 0,
      dayByDate: byDate,
    };
  }, [activeTargetKcal, lastExpenditureUpdateDate, series]);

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
        dashedDates,
        dashedColor: MUTED_LINE_COLOR,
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
      dashedDates,
      partialDates,
      uncertaintyBandByDate,
    ],
  );

  const paused = expenditureStatus === "held";
  const metaContent =
    expenditureStatus !== "none" && latestState?.expenditureKcal != null ? (
      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
        {expenditureStatus === "active" ? (
          <Badge
            variant={confidenceBadgeVariant(latestState.confidence)}
            size="xs"
            title={CONFIDENCE_DETAILS[latestState.confidence]}
          >
            {CONFIDENCE_LABELS[latestState.confidence]}
          </Badge>
        ) : (
          <Badge variant={paused ? "warning" : "secondary"} size="xs">
            {EXPENDITURE_STATUS_LABELS[expenditureStatus]}
          </Badge>
        )}
        <span className="text-xs text-muted-foreground tabular-nums">
          {expenditureStatus === "active" &&
          latestState.expenditureUncertaintyKcal != null
            ? `Heuristic uncertainty ±${formatKcal(latestState.expenditureUncertaintyKcal)} · `
            : ""}
          {formatCount(validIntakeDays)} complete or fasting in this view
        </span>
      </div>
    ) : (
      EXPENDITURE_STATUS_LABELS.none
    );

  const chartAriaLabel = !hasAnyEnergy
    ? "Adaptive expenditure and logged intake chart: no data in this window"
    : `Adaptive expenditure and logged intake chart: ${EXPENDITURE_STATUS_LABELS[expenditureStatus]}${latestState?.expenditureKcal != null ? `, ${formatKcal(latestState.expenditureKcal)}` : ""}, ${formatCount(validIntakeDays)} complete or fasting days in this view`;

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
            {expenditureStatuses.has("active") && (
              <span className="inline-flex items-center gap-1.5">
                <LineSwatch color={TREND_COLOR} />
                {hasUncertaintyBand
                  ? "Adaptive expenditure (heuristic uncertainty band)"
                  : EXPENDITURE_STATUS_LABELS.active}
              </span>
            )}
            {(["initial_baseline", "held"] as const)
              .filter((status) => expenditureStatuses.has(status))
              .map((status) => (
                <span key={status} className="inline-flex items-center gap-1.5">
                  <LineSwatch color={MUTED_LINE_COLOR} dashed />
                  {EXPENDITURE_STATUS_LABELS[status]}
                </span>
              ))}
            {measuredDaysCount > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <ChartSwatch
                  color={INTAKE_COLOR}
                  className="size-2 rounded-full"
                />
                Measured intake
              </span>
            )}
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
          </p>
        ) : null
      }
    >
      {(paused || expenditureStatus === "initial_baseline") && (
        <div className="mb-2 flex items-start gap-1.5 rounded-well bg-warning-surface px-2.5 py-1.5 text-xs text-warning-ink">
          {paused && (
            <PausedIcon
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0"
            />
          )}
          <ResumeProgress overview={overview} />
        </div>
      )}
      {estimatedDates.size > 0 && (
        <Disclosure
          summary="Which days include estimates?"
          className="text-sm text-foreground-secondary"
        >
          <p>
            Estimates can come from a logged portion or from using a known brand
            when another brand lacks calories. Open a day to see the foods
            behind its total.
          </p>
          <ul className="max-h-48 overflow-y-auto">
            {[...estimatedDates].reverse().map((date) => (
              <li key={date}>
                <Link
                  to="/meals"
                  search={{ view: "nutrition", date }}
                  className="inline-flex min-h-11 items-center underline"
                >
                  {formatCalendarDay(date, "dateShort")}
                </Link>
              </li>
            ))}
          </ul>
        </Disclosure>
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
                        ? EXPENDITURE_STATUS_LABELS[
                            day?.expenditureStatus ?? "none"
                          ]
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
                            color={
                              point.seriesId === EXPENDITURE_SERIES_ID &&
                              dashedDates.has(rawDate)
                                ? MUTED_LINE_COLOR
                                : point.seriesColor
                            }
                            dashed={
                              point.seriesId ===
                                IMPORTED_EXPENDITURE_SERIES_ID ||
                              (point.seriesId === EXPENDITURE_SERIES_ID &&
                                dashedDates.has(rawDate))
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
                      {day.expenditureStatus === "active" && (
                        <>
                          {" "}
                          · {CONFIDENCE_LABELS[day.confidence]}
                          {day.expenditureUncertaintyKcal != null &&
                            ` · Heuristic uncertainty ±${formatKcal(day.expenditureUncertaintyKcal)}`}
                        </>
                      )}
                      {day.expenditureStatus === "held" &&
                        day.holdReason &&
                        ` · ${HOLD_REASON_LABELS[day.holdReason]}`}
                      {updateDateByHeldDay.has(rawDate) &&
                        ` · Last updated ${formatCalendarDay(updateDateByHeldDay.get(rawDate)!, "monthDay")}`}
                    </div>
                  )}
                </ChartTooltip>
              );
            }}
            theme={nivoChartTheme}
          />
        </figure>
      )}
      {overview.latestUpdateBreakdown && (
        <ExpenditureUpdateExplanation
          update={overview.latestUpdateBreakdown}
          unit={unit}
          held={paused}
        />
      )}
    </NivoChartCard>
  );
}
