import type { EChartsCoreOption } from "echarts/core";
import { useMemo } from "react";

import {
  escapeTooltipHtml,
  orchardAxisStyle,
  orchardBaseOption,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatDecimal } from "~/lib/number-format";
import { PeriodChart } from "~/ui/data-ink/period-chart";

const BODY_MASS_TYPE = "HKQuantityTypeIdentifierBodyMass";

export function isBodyMassType(type: string): boolean {
  return type === BODY_MASS_TYPE;
}

export function formatWeightValue(value: number, unit?: string | null): string {
  return [formatDecimal(value, 1), unit].filter(Boolean).join(" ");
}

export function formatWeightAxisTick(value: number, interval?: number): string {
  if (interval !== undefined && interval < 1) {
    return formatCount(value, 1);
  }
  return formatCount(Math.round(value), 0);
}

export function buildWeightNiceBounds(
  values: readonly number[],
  options: {
    minSpan?: number;
    padFraction?: number;
    stepCandidates?: readonly number[];
  } = {},
): { min: number; max: number; interval: number } {
  const {
    minSpan = 4,
    padFraction = 0.12,
    stepCandidates = [1, 2, 5, 10, 20],
  } = options;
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
  const lo = Math.min(rawMin - pad, center - minSpan / 2);
  const hi = Math.max(rawMax + pad, center + minSpan / 2);
  const rawStep = Math.max((hi - lo) / 4, 1e-6);
  const step =
    stepCandidates.find((candidate) => candidate >= rawStep) ??
    stepCandidates.at(-1) ??
    Math.ceil(rawStep);

  const snappedMin = Math.round(Math.floor(lo / step) * step * 1000) / 1000;
  let snappedMax = Math.round(Math.ceil(hi / step) * step * 1000) / 1000;
  if (snappedMax <= snappedMin) snappedMax = snappedMin + step;

  return { min: snappedMin, max: snappedMax, interval: step };
}

export function selectWeightDateTicks(
  dates: readonly string[],
  maxTicks = 4,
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

export function WeightSeriesChart({
  dates,
  scaleValues,
  trendValues,
  unit,
  ariaLabel,
  initialDate,
  connectSparseLine = false,
  formatTooltip,
  describe,
}: {
  dates: readonly string[];
  scaleValues: readonly (number | null)[];
  trendValues?: readonly (number | null)[];
  unit?: string | null;
  ariaLabel: string;
  initialDate?: string;
  /** Connect sparse scale readings with a subtle trend line when no smoothed trend exists. */
  connectSparseLine?: boolean;
  formatTooltip?: (date: string, index: number) => string;
  describe?: (index: number, date: string) => string;
}) {
  const tokens = useChartTokens();

  const option = useMemo((): EChartsCoreOption => {
    const axis = orchardAxisStyle(tokens);
    const trendColor = tokens.resolveColor("var(--chart-1)");
    const scaleColor = tokens.resolveColor("var(--chart-4)");
    const allNumeric = [...scaleValues, ...(trendValues ?? [])].filter(
      (v): v is number => v != null && Number.isFinite(v),
    );
    const yBounds = buildWeightNiceBounds(allNumeric);
    const tickSet = new Set(selectWeightDateTicks(dates, 4));

    const series: unknown[] = [];

    if (trendValues?.some((v) => v != null)) {
      series.push({
        id: "weight-trend",
        name: "Trend weight",
        type: "line",
        smooth: 0,
        connectNulls: false,
        showSymbol: false,
        lineStyle: { color: trendColor, width: 2.25 },
        data: [...trendValues],
      });
    } else if (connectSparseLine) {
      series.push({
        id: "weight-trend-guide",
        name: "Weight trend",
        type: "line",
        smooth: 0,
        connectNulls: true,
        showSymbol: false,
        lineStyle: { color: trendColor, width: 1.75 },
        data: [...scaleValues],
      });
    }

    series.push({
      id: "weight-scale",
      name: "Measured weight",
      type: "scatter",
      z: 6,
      symbol: "circle",
      symbolSize: 7,
      itemStyle: {
        color: scaleColor,
        borderColor: tokens.card,
        borderWidth: 1.5,
      },
      data: [...scaleValues],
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
          const rawDate = dates[idx];
          if (!rawDate) return "";
          if (formatTooltip) return formatTooltip(rawDate, idx);
          const scale = scaleValues[idx];
          const trend = trendValues?.[idx];
          if (scale == null && trend == null) return "";
          const parts = [
            `<div style="margin-bottom:4px;font-weight:500;">${escapeTooltipHtml(formatCalendarDay(rawDate, "dateShort"))}</div>`,
          ];
          if (trend != null) {
            parts.push(
              `<div>Trend <strong style="font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatWeightValue(trend, unit))}</strong></div>`,
            );
          }
          if (scale != null) {
            parts.push(
              `<div>Measured <strong style="font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatWeightValue(scale, unit))}</strong></div>`,
            );
          }
          return parts.join("");
        },
      },
      xAxis: {
        type: "category",
        boundaryGap: false,
        data: [...dates],
        ...axis,
        splitLine: { show: false },
        axisLabel: {
          ...axis.axisLabel,
          interval: (_index: number, value: string) => tickSet.has(value),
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
      series,
    };
  }, [
    connectSparseLine,
    dates,
    formatTooltip,
    scaleValues,
    tokens,
    trendValues,
    unit,
  ]);

  return (
    <PeriodChart
      option={option}
      ariaLabel={ariaLabel}
      periods={dates}
      formatPeriod={(date) => formatCalendarDay(date, "dateShort")}
      initial={initialDate}
      describe={
        describe ??
        ((i) => {
          const scale = scaleValues[i];
          const trend = trendValues?.[i];
          if (scale == null && trend == null) return "No reading";
          return [
            scale != null ? `Measured ${formatWeightValue(scale, unit)}` : null,
            trend != null ? `Trend ${formatWeightValue(trend, unit)}` : null,
          ]
            .filter(Boolean)
            .join(" · ");
        })
      }
    />
  );
}
