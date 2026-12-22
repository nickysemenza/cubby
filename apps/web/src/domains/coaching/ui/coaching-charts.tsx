import {
  COMPLETENESS_LABELS,
  CONFIDENCE_DETAILS,
  CONFIDENCE_LABELS,
  EXPENDITURE_STATUS_LABELS,
  HOLD_REASON_LABELS,
  INTAKE_SOURCE_LABELS,
  WEIGHT_SOURCE_LABELS,
  type CoachingDailyStateOut,
  type CoachingOverviewOut,
  type CoachingUpdateBreakdown,
  type CoachingProjectedPoint,
} from "@cubby/schemas/coaching";
import { Link } from "@tanstack/react-router";
import type { EChartsCoreOption } from "echarts/core";
import { useMemo } from "react";

import {
  buildWeightNiceBounds,
  formatWeightAxisTick,
  selectWeightDateTicks,
} from "~/domains/health/ui/weight-series-chart";
import { BODY_WEIGHT_UNIT, kgToLb } from "~/lib/body-weight";
import {
  bandSeries,
  escapeTooltipHtml,
  orchardAxisStyle,
  orchardBaseOption,
  useChartTokens,
} from "~/lib/chart-theme";
import {
  formatKcal,
  formatResumeCriterion,
  formatWeight,
} from "~/lib/coaching-format";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import {
  ChartCard,
  ChartInlineLegend,
  type ChartInlineLegendItem,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { PeriodChart } from "~/ui/data-ink/period-chart";
import { EnergyExpenditureIcon } from "~/ui/icons/energy-expenditure.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";
import { Badge } from "~/ui/primitives/badge";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Disclosure } from "~/ui/surfaces/disclosure";

import {
  confidenceBadgeVariant,
  formatSignedWeightDelta,
  formatWeightVelocity,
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

function niceBounds(
  values: readonly number[],
  minSpan: number,
  options: {
    padFraction?: number;
    stepCandidates: readonly number[];
    floorZero?: boolean;
  },
): { min: number; max: number; interval: number } {
  const { padFraction = 0.12, stepCandidates, floorZero = false } = options;
  if (values.length === 0) {
    return {
      min: 0,
      max: minSpan,
      interval: stepCandidates[0] ?? minSpan / 4,
    };
  }
  let rawMin = values[0]!;
  let rawMax = values[0]!;
  for (const v of values) {
    if (v < rawMin) rawMin = v;
    if (v > rawMax) rawMax = v;
  }
  const span = Math.max(minSpan, rawMax - rawMin);
  const pad = span * padFraction;
  const center = (rawMin + rawMax) / 2;
  let lo = Math.min(rawMin - pad, center - minSpan / 2);
  const hi = Math.max(rawMax + pad, center + minSpan / 2);
  if (floorZero && (rawMin === 0 || lo < 0)) {
    lo = 0;
  }
  const rawStep = Math.max((hi - lo) / 4, 1e-6);
  const step =
    stepCandidates.find((candidate) => candidate >= rawStep) ??
    stepCandidates.at(-1) ??
    Math.ceil(rawStep);

  let snappedMin = Math.floor(lo / step) * step;
  if (floorZero && snappedMin < 0) snappedMin = 0;
  let snappedMax = Math.ceil(hi / step) * step;
  if (snappedMax <= snappedMin) snappedMax = snappedMin + step;

  // Round to avoid floating-point drift like 74.00000000000001
  snappedMin = Math.round(snappedMin * 1000) / 1000;
  snappedMax = Math.round(snappedMax * 1000) / 1000;

  return { min: snappedMin, max: snappedMax, interval: step };
}

/**
 * Split a continuous trend series into solid (active) and dashed (paused or
 * carried) arrays bridged at transition points so no white gap appears when a
 * member switches between active and held/carried days.
 */
export function splitTrendSeries(
  points: ReadonlyArray<{ x: string; y: number | null }>,
  dashedDates: ReadonlySet<string>,
): { active: Array<number | null>; paused: Array<number | null> } {
  const active: Array<number | null> = points.map(() => null);
  const paused: Array<number | null> = points.map(() => null);
  for (let i = 0; i < points.length; i++) {
    const pt = points[i]!;
    if (pt.y == null) continue;
    if (dashedDates.has(pt.x)) {
      paused[i] = pt.y;
      // Bridge backward from the previous active point so transitions connect cleanly.
      const prev = i > 0 ? points[i - 1] : undefined;
      if (prev && prev.y != null && !dashedDates.has(prev.x)) {
        paused[i - 1] = prev.y;
      }
    } else {
      active[i] = pt.y;
      // Bridge forward when transitioning from paused back to active.
      const prev = i > 0 ? points[i - 1] : undefined;
      if (prev && prev.y != null && dashedDates.has(prev.x)) {
        paused[i] = pt.y;
      }
    }
  }
  return { active, paused };
}

/**
 * Convert an uncertainty band map into stacked `(base, span)` arrays for
 * ECharts area rendering. Missing days remain `null` so gaps never bridge.
 */
export function buildUncertaintyBandSeries(
  dates: readonly string[],
  bandByDate: ReadonlyMap<string, { low: number; high: number }>,
): { base: Array<number | null>; span: Array<number | null> } {
  const base: Array<number | null> = [];
  const span: Array<number | null> = [];
  for (const date of dates) {
    const band = bandByDate.get(date);
    if (!band || band.high <= band.low) {
      base.push(null);
      span.push(null);
    } else {
      base.push(band.low);
      span.push(band.high - band.low);
    }
  }
  return { base, span };
}

export type MeasurementDotKind =
  | "fasting"
  | "partial"
  | "estimated"
  | "measured";

export function classifyMeasurementDot(
  date: string,
  sets: {
    fastingDates?: ReadonlySet<string>;
    partialDates?: ReadonlySet<string>;
    estimatedDates?: ReadonlySet<string>;
  },
): MeasurementDotKind {
  if (sets.fastingDates?.has(date)) return "fasting";
  if (sets.partialDates?.has(date)) return "partial";
  if (sets.estimatedDates?.has(date)) return "estimated";
  return "measured";
}

function lineSwatchHtml(
  color: string,
  opts?: { dashed?: boolean; dotted?: boolean },
): string {
  const style = opts?.dotted ? "dotted" : opts?.dashed ? "dashed" : "solid";
  return `<span style="display:inline-block;width:14px;border-top:2px ${style} ${escapeTooltipHtml(color)};flex-shrink:0;"></span>`;
}

function dotSwatchHtml(
  color: string,
  kind: MeasurementDotKind = "measured",
): string {
  const safe = escapeTooltipHtml(color);
  if (kind === "fasting") {
    return `<span style="display:inline-block;width:8px;height:8px;transform:rotate(45deg);border-radius:1px;background:${safe};flex-shrink:0;"></span>`;
  }
  if (kind === "partial" || kind === "estimated") {
    const borderStyle = kind === "partial" ? "dashed" : "solid";
    return `<span style="display:inline-block;width:8px;height:8px;border-radius:999px;background:var(--card);border:1.75px ${borderStyle} ${safe};flex-shrink:0;"></span>`;
  }
  return `<span style="display:inline-block;width:8px;height:8px;border-radius:999px;background:${safe};flex-shrink:0;"></span>`;
}

export function WeightTrendChart({
  series,
  targetWeightKg,
  hasHistoricalData = false,
  projectedWeightPoints,
}: {
  series: readonly CoachingDailyStateOut[];
  targetWeightKg: number | null;
  hasHistoricalData?: boolean;
  projectedWeightPoints: readonly CoachingProjectedPoint[];
}) {
  const tokens = useChartTokens();
  const {
    allDates,
    trendPoints,
    scalePoints,
    benchmarkPoints,
    projectionByDate,
    rows,
    xTickSet,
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
    const trendPts: Array<{ x: string; y: number | null }> = [];
    const scalePts: Array<{ x: string; y: number | null }> = [];
    const benchPts: Array<{ x: string; y: number | null }> = [];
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
          ? Math.round(kgToLb(day.trendWeightKg) * 100) / 100
          : null;
      const scale =
        day.scaleWeightKg != null
          ? Math.round(kgToLb(day.scaleWeightKg) * 100) / 100
          : null;
      const bench =
        day.benchmarks?.trendWeightKg != null
          ? Math.round(kgToLb(day.benchmarks.trendWeightKg) * 100) / 100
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

      trendPts.push({ x: day.date, y: trend });
      scalePts.push({ x: day.date, y: scale });
      benchPts.push({ x: day.date, y: bench });
    }

    if (targetWeightKg != null && numericValues.length > 0) {
      numericValues.push(kgToLb(targetWeightKg));
    }

    const anchor = trendPts.findLast((point) => point.y != null);
    const futurePoints = projectedWeightPoints
      .filter((point) => anchor && point.date > anchor.x)
      .map((point) => ({
        x: point.date,
        y: Math.round(kgToLb(point.projectedWeightKg) * 100) / 100,
      }));
    const hasProj = anchor != null && futurePoints.length > 0;
    const projMap = new Map<string, number>();
    if (hasProj && anchor && anchor.y != null) {
      projMap.set(anchor.x, anchor.y);
      for (const point of futurePoints) {
        projMap.set(point.x, point.y);
        numericValues.push(point.y);
      }
    }

    const combinedDates = [...dates, ...futurePoints.map((p) => p.x)];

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
            `Measured ${formatWeight(day.scaleWeightKg, 1)}${src ? ` (${src})` : ""}`,
          );
        } else if (day.trendWeightKg != null) {
          parts.push("No weigh-in · Carried trend");
        }
        if (day.benchmarks?.trendWeightKg != null) {
          const delta =
            day.trendWeightKg != null
              ? formatSignedWeightDelta(
                  day.trendWeightKg - day.benchmarks.trendWeightKg,
                  2,
                )
              : null;
          parts.push(
            `Imported ${formatWeight(day.benchmarks.trendWeightKg, 1)}${delta ? ` (Δ ${delta})` : ""}`,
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
          value: Math.round(kgToLb(primaryKg) * 100) / 100,
          color: day.trendWeightKg != null ? TREND_COLOR : SCALE_COLOR,
          detail: parts.join(" · "),
        };
      });

    return {
      allDates: combinedDates,
      trendPoints: trendPts,
      scalePoints: scalePts,
      benchmarkPoints: benchPts,
      projectionByDate: projMap,
      rows: tableRows,
      xTickSet: new Set(selectWeightDateTicks(combinedDates, 4)),
      yBounds: buildWeightNiceBounds(numericValues, {
        minSpan: 4,
        stepCandidates: [1, 2, 5, 10, 20],
      }),
      hasBenchmark: hasBench,
      weighInCount: weighIns,
      hasAnyWeight: numericValues.length > 0,
      dayByDate: byDate,
      latestTrendDay: latestTrend,
      carriedDates: carried,
      hasProjection: hasProj,
      hasSolidTrend: trendPts.some(
        (point) => point.y != null && !carried.has(point.x),
      ),
    };
  }, [projectedWeightPoints, series, targetWeightKg]);

  const targetLb = targetWeightKg != null ? kgToLb(targetWeightKg) : null;

  const option = useMemo((): EChartsCoreOption => {
    const axis = orchardAxisStyle(tokens);
    const trendColor = tokens.resolveColor(TREND_COLOR);
    const scaleColor = tokens.resolveColor(SCALE_COLOR);
    const benchColor = tokens.resolveColor(BENCHMARK_COLOR);
    const paddedTrend = allDates.map(
      (d, i) => trendPoints[i] ?? { x: d, y: null },
    );
    const { active, paused } = splitTrendSeries(paddedTrend, carriedDates);

    const chartSeries: unknown[] = [];

    if (hasBenchmark) {
      chartSeries.push({
        id: IMPORTED_TREND_SERIES_ID,
        name: IMPORTED_TREND_SERIES_ID,
        type: "line",
        smooth: 0,
        connectNulls: false,
        showSymbol: false,
        lineStyle: { color: benchColor, width: 1.5, type: [4, 4] },
        data: allDates.map((_, i) => benchmarkPoints[i]?.y ?? null),
      });
    }

    chartSeries.push({
      id: `${WEIGHT_TREND_SERIES_ID}:active`,
      name: WEIGHT_TREND_SERIES_ID,
      type: "line",
      smooth: 0,
      connectNulls: false,
      showSymbol: false,
      lineStyle: { color: trendColor, width: 2.25 },
      data: active,
      markLine:
        targetLb != null
          ? {
              silent: true,
              symbol: "none",
              lineStyle: {
                color: tokens.mutedForeground,
                width: 1,
                type: [4, 4],
              },
              label: {
                formatter: `Target ${formatWeight(targetWeightKg, 1)}`,
                position: "insideStartTop",
                color: tokens.mutedForeground,
                fontFamily: tokens.fontMono,
                fontSize: 11,
              },
              data: [{ yAxis: targetLb }],
            }
          : undefined,
    });

    if (paused.some((v) => v != null)) {
      chartSeries.push({
        id: `${WEIGHT_TREND_SERIES_ID}:carried`,
        name: "Carried trend",
        type: "line",
        smooth: 0,
        connectNulls: false,
        showSymbol: false,
        lineStyle: { color: trendColor, width: 2, type: [5, 4] },
        data: paused,
      });
    }

    if (hasProjection) {
      chartSeries.push({
        id: GOAL_PACE_SERIES_ID,
        name: GOAL_PACE_SERIES_ID,
        type: "line",
        smooth: 0,
        connectNulls: false,
        showSymbol: false,
        lineStyle: { color: trendColor, width: 1.75, type: "dotted" },
        data: allDates.map((d) => projectionByDate.get(d) ?? null),
      });
    }

    chartSeries.push({
      id: SCALE_WEIGHT_SERIES_ID,
      name: SCALE_WEIGHT_SERIES_ID,
      type: "scatter",
      z: 6,
      symbol: "circle",
      symbolSize: 7,
      itemStyle: {
        color: scaleColor,
        borderColor: tokens.card,
        borderWidth: 1.5,
      },
      data: allDates.map((_, i) => scalePoints[i]?.y ?? null),
    });

    return {
      ...orchardBaseOption(tokens),
      grid: { top: 16, right: 20, bottom: 32, left: 50 },
      tooltip: {
        ...orchardBaseOption(tokens).tooltip,
        trigger: "axis",
        axisPointer: {
          type: "line",
          lineStyle: { color: tokens.mutedForeground, opacity: 0.6 },
        },
        formatter: (params: unknown) => {
          const items = Array.isArray(params) ? params : [params];
          const first = items[0] as { dataIndex?: number } | undefined;
          const idx = first?.dataIndex;
          if (typeof idx !== "number") return "";
          const rawDate = allDates[idx];
          if (!rawDate) return "";
          const day = dayByDate.get(rawDate);
          const lines: string[] = [
            `<div style="margin-bottom:4px;font-weight:500;">${escapeTooltipHtml(formatCalendarDay(rawDate, "dateShort"))}</div>`,
          ];
          const trendVal = trendPoints[idx]?.y;
          const scaleVal = scalePoints[idx]?.y;
          const benchVal = benchmarkPoints[idx]?.y;
          const projVal = projectionByDate.get(rawDate);

          if (trendVal != null) {
            const isCarried = carriedDates.has(rawDate);
            lines.push(
              `<div style="display:flex;align-items:center;gap:8px;margin-top:2px;">${lineSwatchHtml(trendColor, { dashed: isCarried })}<span>${isCarried ? "Carried trend" : "Trend estimate"}</span><strong style="margin-left:auto;padding-left:10px;font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(`${formatCount(trendVal, 1)} ${BODY_WEIGHT_UNIT}`)}</strong></div>`,
            );
          }
          if (scaleVal != null) {
            lines.push(
              `<div style="display:flex;align-items:center;gap:8px;margin-top:2px;">${dotSwatchHtml(scaleColor)}<span>Measured scale</span><strong style="margin-left:auto;padding-left:10px;font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(`${formatCount(scaleVal, 1)} ${BODY_WEIGHT_UNIT}`)}</strong></div>`,
            );
          }
          if (projVal != null && rawDate !== latestTrendDay?.date) {
            lines.push(
              `<div style="display:flex;align-items:center;gap:8px;margin-top:2px;">${lineSwatchHtml(trendColor, { dotted: true })}<span>${escapeTooltipHtml(GOAL_PACE_SERIES_ID)}</span><strong style="margin-left:auto;padding-left:10px;font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(`${formatCount(projVal, 1)} ${BODY_WEIGHT_UNIT}`)}</strong></div>`,
            );
          }
          if (benchVal != null) {
            lines.push(
              `<div style="display:flex;align-items:center;gap:8px;margin-top:2px;">${lineSwatchHtml(benchColor, { dashed: true })}<span>${escapeTooltipHtml(IMPORTED_TREND_SERIES_ID)}</span><strong style="margin-left:auto;padding-left:10px;font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(`${formatCount(benchVal, 1)} ${BODY_WEIGHT_UNIT}`)}</strong></div>`,
            );
          }
          if (day) {
            const foot =
              day.scaleWeightKg != null
                ? day.weightSource
                  ? WEIGHT_SOURCE_LABELS[day.weightSource]
                  : "Measured reading"
                : day.trendWeightKg != null
                  ? "No weigh-in · Carried trend"
                  : "No weigh-in";
            const vel =
              day.weightVelocityKgPerWeek != null
                ? ` · ${formatWeightVelocity(day.weightVelocityKgPerWeek)}`
                : "";
            lines.push(
              `<div style="margin-top:4px;padding-top:4px;border-top:1px solid ${tokens.border};font-size:11px;color:${tokens.mutedForeground};">${escapeTooltipHtml(foot + vel)}</div>`,
            );
          }
          return lines.join("");
        },
      },
      xAxis: {
        type: "category",
        boundaryGap: false,
        data: allDates,
        ...axis,
        splitLine: { show: false },
        axisLabel: {
          ...axis.axisLabel,
          interval: (_index: number, value: string) => xTickSet.has(value),
          formatter: (value: string) => formatCalendarDay(value, "monthDay"),
        },
      },
      yAxis: {
        type: "value",
        min: yBounds.min,
        max: yBounds.max,
        interval: yBounds.interval,
        ...axis,
        axisLabel: {
          ...axis.axisLabel,
          formatter: (value: number) =>
            formatWeightAxisTick(value, yBounds.interval),
        },
      },
      series: chartSeries,
    };
  }, [
    tokens,
    allDates,
    trendPoints,
    scalePoints,
    benchmarkPoints,
    projectionByDate,
    carriedDates,
    hasBenchmark,
    hasProjection,
    targetLb,
    targetWeightKg,
    dayByDate,
    latestTrendDay,
    xTickSet,
    yBounds,
  ]);

  const meta = !hasAnyWeight
    ? "No scale weigh-ins in this window"
    : [
        weighInCount > 0
          ? `${formatCount(weighInCount)} measured ${weighInCount === 1 ? "weigh-in" : "weigh-ins"}`
          : "No new weigh-ins · Carried trend",
        latestTrendDay?.weightVelocityKgPerWeek != null
          ? formatWeightVelocity(latestTrendDay.weightVelocityKgPerWeek)
          : null,
      ]
        .filter(Boolean)
        .join(" · ");

  const chartAriaLabel = !hasAnyWeight
    ? "Weight trend chart: no weigh-ins in this window"
    : `Weight trend chart: ${formatCount(weighInCount)} measured weigh-ins${latestTrendDay?.trendWeightKg != null ? `, latest trend ${formatWeight(latestTrendDay.trendWeightKg, 1)}` : ""}${targetWeightKg != null ? `, target ${formatWeight(targetWeightKg, 1)}` : ""}`;

  const heroWeightKg =
    latestTrendDay?.trendWeightKg ??
    series.findLast((day) => day.scaleWeightKg != null)?.scaleWeightKg ??
    null;

  const titleNode = (
    <span className="inline-flex items-center gap-1.5">
      <WeightIcon
        className="size-3.5 shrink-0 text-muted-foreground"
        aria-hidden
      />
      Weight trend
    </span>
  );

  const legendItems: ChartInlineLegendItem[] = hasAnyWeight
    ? [
        ...(hasSolidTrend
          ? [
              {
                key: "trend",
                label: "Trend estimate",
                value:
                  latestTrendDay?.trendWeightKg != null
                    ? formatWeight(latestTrendDay.trendWeightKg, 1)
                    : undefined,
                color: TREND_COLOR,
              },
            ]
          : []),
        ...(weighInCount > 0
          ? [
              {
                key: "scale",
                label: "Measured weigh-in",
                value: `${formatCount(weighInCount)}×`,
                color: SCALE_COLOR,
              },
            ]
          : []),
        ...(carriedDates.size > 0
          ? [
              {
                key: "carried",
                label: "Carried trend",
                color: TREND_COLOR,
                pattern: "hatch" as const,
              },
            ]
          : []),
        ...(hasProjection
          ? [
              {
                key: "goal-pace",
                label: GOAL_PACE_SERIES_ID,
                color: TREND_COLOR,
                pattern: "dots" as const,
              },
            ]
          : []),
        ...(hasBenchmark
          ? [
              {
                key: "benchmark",
                label: "Imported benchmark",
                color: BENCHMARK_COLOR,
                pattern: "hatch" as const,
              },
            ]
          : []),
        ...(targetLb != null
          ? [
              {
                key: "target",
                label: "Target",
                value: formatWeight(targetWeightKg, 1),
                color: MUTED_LINE_COLOR,
                pattern: "hatch" as const,
              },
            ]
          : []),
      ]
    : [];

  return (
    <ChartCard
      eyebrow={heroWeightKg != null ? titleNode : undefined}
      hero={heroWeightKg != null ? formatWeight(heroWeightKg, 1) : undefined}
      title={heroWeightKg == null ? titleNode : undefined}
      meta={meta}
      rows={rows}
      rowsLabel="Daily weight trend and scale weigh-ins"
      formatValue={(value) => `${formatCount(value, 1)} ${BODY_WEIGHT_UNIT}`}
      total={null}
      legend={
        legendItems.length > 0 ? (
          <ChartInlineLegend items={legendItems} />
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
          <PeriodChart
            option={option}
            ariaLabel={chartAriaLabel}
            periods={allDates}
            formatPeriod={(date) => formatCalendarDay(date, "dateShort")}
            initial={latestTrendDay?.date}
            describe={(i, date) => {
              const trend = trendPoints[i]?.y,
                scale = scalePoints[i]?.y,
                goal = projectionByDate.get(date);
              return (
                [
                  scale != null && "Measured " + formatCount(scale, 1),
                  trend != null &&
                    (carriedDates.has(date) ? "Carried " : "Trend ") +
                      formatCount(trend, 1),
                  goal != null &&
                    date !== latestTrendDay?.date &&
                    "Goal " + formatCount(goal, 1),
                ]
                  .filter(Boolean)
                  .join(" · ") +
                (scale != null || trend != null || goal != null
                  ? " " + BODY_WEIGHT_UNIT
                  : "No reading")
              );
            }}
          />
        </figure>
      )}
    </ChartCard>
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
  held,
}: {
  update: CoachingUpdateBreakdown;
  held: boolean;
}) {
  const date = formatCalendarDay(update.date, "monthDay");
  const weightChange = formatWeight(Math.abs(update.trendWeightDeltaKg), 2);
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
              {formatWeight(update.trendWeightStartKg, 4)} →{" "}
              {formatWeight(update.trendWeightEndKg, 4)} (
              {formatSignedWeightDelta(update.trendWeightDeltaKg, 4)}) ·{" "}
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
  activeTargetKcal,
}: {
  overview: ExpenditureOverview;
  activeTargetKcal: number | null;
}) {
  const tokens = useChartTokens();
  const { series, latestState, expenditureStatus, lastExpenditureUpdateDate } =
    overview;
  const {
    dates,
    expenditurePoints,
    intakePoints,
    benchmarkPoints,
    rows,
    xTickSet,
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
    const allDates = series.map((d) => d.date);
    const byDate = new Map<string, CoachingDailyStateOut>();
    const expPts: Array<{ x: string; y: number | null }> = [];
    const inPts: Array<{ x: string; y: number | null }> = [];
    const benchPts: Array<{ x: string; y: number | null }> = [];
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

      expPts.push({ x: day.date, y: exp });
      inPts.push({ x: day.date, y: intake });
      benchPts.push({ x: day.date, y: bench });
    }

    if (activeTargetKcal != null && numericValues.length > 0) {
      numericValues.push(activeTargetKcal);
    }

    const tableRows: ChartRowsDatum[] = series
      .flatMap<ChartRowsDatum>((day, index) => {
        const intake = inPts[index]!.y;
        const benchmark = benchPts[index]!.y;
        const value = expPts[index]!.y ?? intake ?? benchmark;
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
      dates: allDates,
      expenditurePoints: expPts,
      intakePoints: inPts,
      benchmarkPoints: benchPts,
      rows: tableRows,
      xTickSet: new Set(selectSparseDateTicks(allDates, 4)),
      yBounds: niceBounds(numericValues, 400, {
        padFraction: 0.14,
        stepCandidates: [100, 200, 250, 500, 1000, 2000],
        floorZero: true,
      }),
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

  const option = useMemo((): EChartsCoreOption => {
    const axis = orchardAxisStyle(tokens);
    const trendColor = tokens.resolveColor(TREND_COLOR);
    const intakeColor = tokens.resolveColor(INTAKE_COLOR);
    const mutedColor = tokens.resolveColor(MUTED_LINE_COLOR);
    const benchColor = tokens.resolveColor(BENCHMARK_COLOR);
    const warningColor = tokens.resolveColor("var(--warning)");
    const infoColor = tokens.resolveColor("var(--info)");

    const { active, paused } = splitTrendSeries(expenditurePoints, dashedDates);
    const band = buildUncertaintyBandSeries(dates, uncertaintyBandByDate);

    const chartSeries: unknown[] = [];

    if (hasUncertaintyBand) {
      chartSeries.push(
        ...bandSeries({
          name: "Uncertainty",
          low: band.base,
          high: band.base.map((low, i) => {
            const span = band.span[i];
            return low == null || span == null ? null : low + span;
          }),
          color: TREND_COLOR,
          tokens,
          stackId: "uncertainty",
        }),
      );
    }

    if (hasBenchmark) {
      chartSeries.push({
        id: IMPORTED_EXPENDITURE_SERIES_ID,
        name: IMPORTED_EXPENDITURE_SERIES_ID,
        type: "line",
        smooth: 0,
        connectNulls: false,
        showSymbol: false,
        lineStyle: { color: benchColor, width: 1.5, type: [4, 4] },
        data: benchmarkPoints.map((p) => p.y),
      });
    }

    chartSeries.push({
      id: `${EXPENDITURE_SERIES_ID}:active`,
      name: EXPENDITURE_SERIES_ID,
      type: "line",
      smooth: 0,
      connectNulls: false,
      showSymbol: false,
      lineStyle: { color: trendColor, width: 2.25 },
      data: active,
      markLine:
        activeTargetKcal != null
          ? {
              silent: true,
              symbol: "none",
              lineStyle: {
                color: tokens.mutedForeground,
                width: 1,
                type: [4, 4],
              },
              label: { show: false },
              data: [{ yAxis: activeTargetKcal }],
            }
          : undefined,
    });

    if (paused.some((v) => v != null)) {
      chartSeries.push({
        id: `${EXPENDITURE_SERIES_ID}:paused`,
        name: "Paused expenditure",
        type: "line",
        smooth: 0,
        connectNulls: false,
        showSymbol: false,
        lineStyle: { color: mutedColor, width: 2, type: [5, 4] },
        data: paused,
      });
    }

    chartSeries.push({
      id: LOGGED_INTAKE_SERIES_ID,
      name: LOGGED_INTAKE_SERIES_ID,
      type: "scatter",
      z: 6,
      data: intakePoints.map((pt) => {
        if (pt.y == null) return null;
        const kind = classifyMeasurementDot(pt.x, {
          fastingDates,
          partialDates,
          estimatedDates,
        });
        if (kind === "fasting") {
          return {
            value: pt.y,
            symbol: "diamond",
            symbolSize: 8,
            itemStyle: {
              color: infoColor,
              borderColor: tokens.card,
              borderWidth: 1.5,
            },
          };
        }
        if (kind === "partial") {
          return {
            value: pt.y,
            symbol: "circle",
            symbolSize: 7,
            itemStyle: {
              color: tokens.card,
              borderColor: warningColor,
              borderWidth: 2,
              borderType: "dashed",
            },
          };
        }
        if (kind === "estimated") {
          return {
            value: pt.y,
            symbol: "circle",
            symbolSize: 7,
            itemStyle: {
              color: tokens.card,
              borderColor: intakeColor,
              borderWidth: 2,
            },
          };
        }
        return {
          value: pt.y,
          symbol: "circle",
          symbolSize: 7,
          itemStyle: {
            color: intakeColor,
            borderColor: tokens.card,
            borderWidth: 1.5,
          },
        };
      }),
    });

    return {
      ...orchardBaseOption(tokens),
      grid: { top: 16, right: 20, bottom: 32, left: 54 },
      tooltip: {
        ...orchardBaseOption(tokens).tooltip,
        trigger: "axis",
        axisPointer: {
          type: "line",
          lineStyle: { color: tokens.mutedForeground, opacity: 0.6 },
        },
        formatter: (params: unknown) => {
          const items = Array.isArray(params) ? params : [params];
          const first = items[0] as { dataIndex?: number } | undefined;
          const idx = first?.dataIndex;
          if (typeof idx !== "number") return "";
          const rawDate = dates[idx];
          if (!rawDate) return "";
          const day = dayByDate.get(rawDate);
          const lines: string[] = [
            `<div style="margin-bottom:4px;font-weight:500;">${escapeTooltipHtml(formatCalendarDay(rawDate, "dateShort"))}</div>`,
          ];
          const expVal = expenditurePoints[idx]?.y;
          const intakeVal = intakePoints[idx]?.y;
          const benchVal = benchmarkPoints[idx]?.y;

          if (expVal != null) {
            const isDashed = dashedDates.has(rawDate);
            const expLabel =
              EXPENDITURE_STATUS_LABELS[day?.expenditureStatus ?? "none"];
            lines.push(
              `<div style="display:flex;align-items:center;gap:8px;margin-top:2px;">${lineSwatchHtml(isDashed ? mutedColor : trendColor, { dashed: isDashed })}<span>${escapeTooltipHtml(expLabel)}</span><strong style="margin-left:auto;padding-left:10px;font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatKcal(expVal))}</strong></div>`,
            );
          }
          if (intakeVal != null) {
            const kind = classifyMeasurementDot(rawDate, {
              fastingDates,
              partialDates,
              estimatedDates,
            });
            const intakeLabel =
              kind === "fasting"
                ? "Fasting"
                : kind === "partial"
                  ? `${COMPLETENESS_LABELS[day?.dayCompleteness ?? "partial"]} intake`
                  : kind === "estimated"
                    ? "Intake (est.)"
                    : "Measured intake";
            const swatchCol =
              kind === "fasting"
                ? infoColor
                : kind === "partial"
                  ? warningColor
                  : intakeColor;
            lines.push(
              `<div style="display:flex;align-items:center;gap:8px;margin-top:2px;">${dotSwatchHtml(swatchCol, kind)}<span>${escapeTooltipHtml(intakeLabel)}</span><strong style="margin-left:auto;padding-left:10px;font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatKcal(intakeVal))}</strong></div>`,
            );
          }
          if (benchVal != null) {
            lines.push(
              `<div style="display:flex;align-items:center;gap:8px;margin-top:2px;">${lineSwatchHtml(benchColor, { dashed: true })}<span>${escapeTooltipHtml(IMPORTED_EXPENDITURE_SERIES_ID)}</span><strong style="margin-left:auto;padding-left:10px;font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatKcal(benchVal))}</strong></div>`,
            );
          }
          if (day) {
            const details: string[] = [
              COMPLETENESS_LABELS[day.dayCompleteness],
            ];
            if (day.expenditureStatus === "active") {
              details.push(CONFIDENCE_LABELS[day.confidence]);
              if (day.expenditureUncertaintyKcal != null) {
                details.push(
                  `Heuristic uncertainty ±${formatKcal(day.expenditureUncertaintyKcal)}`,
                );
              }
            }
            if (day.expenditureStatus === "held" && day.holdReason) {
              details.push(HOLD_REASON_LABELS[day.holdReason]);
            }
            const updated = updateDateByHeldDay.get(rawDate);
            if (updated) {
              details.push(
                `Last updated ${formatCalendarDay(updated, "monthDay")}`,
              );
            }
            lines.push(
              `<div style="margin-top:4px;padding-top:4px;border-top:1px solid ${tokens.border};font-size:11px;color:${tokens.mutedForeground};">${escapeTooltipHtml(details.join(" · "))}</div>`,
            );
          }
          return lines.join("");
        },
      },
      xAxis: {
        type: "category",
        boundaryGap: false,
        data: dates,
        ...axis,
        splitLine: { show: false },
        axisLabel: {
          ...axis.axisLabel,
          interval: (_index: number, value: string) => xTickSet.has(value),
          formatter: (value: string) => formatCalendarDay(value, "monthDay"),
        },
      },
      yAxis: {
        type: "value",
        min: yBounds.min,
        max: yBounds.max,
        interval: yBounds.interval,
        ...axis,
        axisLabel: {
          ...axis.axisLabel,
          formatter: (value: number) => formatCount(value, 0),
        },
      },
      series: chartSeries,
    };
  }, [
    tokens,
    dates,
    expenditurePoints,
    intakePoints,
    benchmarkPoints,
    dashedDates,
    uncertaintyBandByDate,
    hasUncertaintyBand,
    hasBenchmark,
    activeTargetKcal,
    fastingDates,
    partialDates,
    estimatedDates,
    dayByDate,
    updateDateByHeldDay,
    xTickSet,
    yBounds,
  ]);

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

  const heroKcal =
    expenditureStatus !== "none" && latestState?.expenditureKcal != null
      ? latestState.expenditureKcal
      : null;

  const titleNode = (
    <span className="inline-flex items-center gap-1.5">
      <EnergyExpenditureIcon
        className="size-3.5 shrink-0 text-muted-foreground"
        aria-hidden
      />
      Adaptive expenditure & intake
    </span>
  );

  const legendItems: ChartInlineLegendItem[] = hasAnyEnergy
    ? [
        ...(expenditureStatuses.has("active")
          ? [
              {
                key: "exp-active",
                label: hasUncertaintyBand
                  ? "Adaptive expenditure (heuristic uncertainty band)"
                  : EXPENDITURE_STATUS_LABELS.active,
                value:
                  expenditureStatus === "active" &&
                  latestState?.expenditureKcal != null
                    ? formatKcal(latestState.expenditureKcal)
                    : undefined,
                color: TREND_COLOR,
              },
            ]
          : []),
        ...(["initial_baseline", "held"] as const)
          .filter((status) => expenditureStatuses.has(status))
          .map((status) => ({
            key: `exp-${status}`,
            label: EXPENDITURE_STATUS_LABELS[status],
            color: MUTED_LINE_COLOR,
            pattern: "hatch" as const,
          })),
        ...(measuredDaysCount > 0
          ? [
              {
                key: "intake-measured",
                label: "Measured intake",
                value: `${formatCount(measuredDaysCount)}d`,
                color: INTAKE_COLOR,
              },
            ]
          : []),
        ...(estimatedDaysCount > 0
          ? [
              {
                key: "intake-estimated",
                label: "Includes estimates",
                value: `${formatCount(estimatedDaysCount)}d`,
                color: INTAKE_COLOR,
                pattern: "dots" as const,
              },
            ]
          : []),
        ...(partialDaysCount > 0
          ? [
              {
                key: "intake-partial",
                label: "Partial / uncertain",
                value: `${formatCount(partialDaysCount)}d`,
                color: "var(--warning)",
                pattern: "dots" as const,
              },
            ]
          : []),
        ...(activeTargetKcal != null
          ? [
              {
                key: "weekly-average",
                label: "Current weekly average",
                value: formatKcal(activeTargetKcal),
                color: MUTED_LINE_COLOR,
                pattern: "hatch" as const,
              },
            ]
          : []),
        ...(fastingDaysCount > 0
          ? [
              {
                key: "intake-fasting",
                label: "Fasting (0 kcal)",
                value: `${formatCount(fastingDaysCount)}d`,
                color: "var(--info)",
              },
            ]
          : []),
        ...(hasBenchmark
          ? [
              {
                key: "exp-benchmark",
                label: "Imported benchmark",
                color: BENCHMARK_COLOR,
                pattern: "hatch" as const,
              },
            ]
          : []),
      ]
    : [];

  return (
    <ChartCard
      eyebrow={heroKcal != null ? titleNode : undefined}
      hero={heroKcal != null ? formatKcal(heroKcal) : undefined}
      title={heroKcal == null ? titleNode : undefined}
      meta={metaContent}
      rows={rows}
      rowsLabel="Daily adaptive expenditure and logged intake"
      formatValue={(value) => formatKcal(value)}
      total={null}
      legend={
        legendItems.length > 0 ? (
          <ChartInlineLegend items={legendItems} />
        ) : null
      }
    >
      {expenditureStatus === "initial_baseline" && (
        <div className="mb-2 flex items-start gap-1.5 rounded-well bg-warning-surface px-2.5 py-1.5 text-xs text-warning-ink">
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
          icon={EnergyExpenditureIcon}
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
          <PeriodChart
            option={option}
            ariaLabel={chartAriaLabel}
            periods={dates}
            formatPeriod={(date) => formatCalendarDay(date, "dateShort")}
            describe={(i, date) => {
              const energy = expenditurePoints[i]?.y,
                intake = intakePoints[i]?.y;
              const intakeLabel = fastingDates.has(date)
                ? "Explicit fasting (0 kcal)"
                : intake != null
                  ? `Intake ${formatKcal(intake)}${
                      partialDates.has(date)
                        ? " (partial)"
                        : estimatedDates.has(date)
                          ? " (includes estimates)"
                          : ""
                    }`
                  : "Not logged";
              return (
                [
                  energy != null && "Expenditure " + formatKcal(energy),
                  intakeLabel,
                ]
                  .filter(Boolean)
                  .join(" · ") || "No reading"
              );
            }}
            source={(date) => (
              <Link
                to="/meals"
                search={{ view: "nutrition", date }}
                className="text-link hover:underline"
              >
                Day log
              </Link>
            )}
          />
        </figure>
      )}
      {overview.latestUpdateBreakdown && (
        <ExpenditureUpdateExplanation
          update={overview.latestUpdateBreakdown}
          held={paused}
        />
      )}
    </ChartCard>
  );
}
