import type { EChartsCoreOption } from "echarts/core";

import {
  PARTIAL_LINE_DASH,
  orchardAxisPointer,
  patternedItemStyle,
  type ChartTokens,
} from "~/lib/chart-theme";

/**
 * Which way a negative value reads. `expense` (spend series) treats a negative
 * as a credit — good news, green. `cashflow` (net/income series) treats it as
 * money leaving — crimson.
 */
export type ValuePolarity = "expense" | "cashflow";

/** Frameless micro-chart chrome shared by every SVG spark. */
const MICRO_GRID = {
  left: 2,
  right: 2,
  top: 3,
  bottom: 3,
  containLabel: false,
};

function microBase() {
  return {
    animation: false,
    backgroundColor: "transparent",
    tooltip: { show: false },
    axisPointer: { show: false },
  };
}

function finite(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value);
}

function hiddenCategoryAxis(count: number, boundaryGap: boolean) {
  return {
    type: "category" as const,
    show: false,
    boundaryGap,
    data: Array.from({ length: count }, (_, index) => index),
  };
}

function hiddenValueAxis(extra?: Record<string, unknown>) {
  return { type: "value" as const, show: false, scale: false, ...extra };
}

/** Last index holding a finite value, or -1. */
function lastFiniteIndex(values: readonly (number | null)[]) {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    if (finite(values[index])) return index;
  }
  return -1;
}

/**
 * Direction tone for a spark under a polarity: under `expense` a rise is bad
 * news (destructive) and a fall good (positive); `cashflow` the reverse.
 */
export function trendColor(
  values: readonly (number | null)[],
  polarity: ValuePolarity | undefined,
  tokens: ChartTokens,
  fallback: string,
): string {
  if (!polarity) return fallback;
  const first = values.find(finite);
  const lastIndex = lastFiniteIndex(values);
  const last = lastIndex < 0 ? undefined : values[lastIndex];
  if (first == null || last == null || first === last) return fallback;
  const rising = last > first;
  const good = polarity === "expense" ? !rising : rising;
  return good ? tokens.positive : tokens.destructive;
}

export interface SparkLineOptionInput {
  values: readonly (number | null)[];
  tokens: ChartTokens;
  /** CSS color for the line; defaults to `--chart-1`. */
  color?: string;
  /** Soft gradient area under the line. */
  area?: boolean;
  /** Index of an in-progress bucket; the segment into it draws dashed. */
  partialIndex?: number | null;
  /** A ghost reference: a flat value (e.g. average pace) or its own series. */
  reference?: number | readonly (number | null)[] | null;
  /** Color the line by direction under a polarity. */
  polarity?: ValuePolarity;
  /** Enable a programmatically controlled crosshair. */
  scrubbable?: boolean;
}

/**
 * A frameless sparkline: line, optional area, last-point dot, dashed partial
 * tail, dashed ghost reference, and the shared cursor's hairline. Missing
 * buckets are gaps, never zero.
 */
export function sparkLineOption({
  values,
  tokens,
  color,
  area = false,
  partialIndex,
  reference,
  polarity,
  scrubbable,
}: SparkLineOptionInput): EChartsCoreOption {
  const base = tokens.resolveColor(color ?? "var(--chart-1)");
  const stroke = trendColor(values, polarity, tokens, base);
  const n = values.length;
  const hasPartial =
    partialIndex != null &&
    Number.isInteger(partialIndex) &&
    partialIndex >= 0 &&
    partialIndex < n;
  const settled = hasPartial
    ? values.map((value, index) => (index < partialIndex ? value : null))
    : [...values];
  const series: Record<string, unknown>[] = [];

  if (reference != null) {
    const ghost =
      typeof reference === "number"
        ? values.map(() => reference)
        : values.map((_, index) => reference[index] ?? null);
    series.push({
      id: "reference",
      type: "line",
      data: ghost,
      symbol: "none",
      silent: true,
      connectNulls: false,
      lineStyle: {
        color: tokens.mutedForeground,
        width: 1.2,
        type: [3, 3],
        opacity: 0.65,
      },
      z: 1,
    });
  }

  series.push({
    id: "value",
    type: "line",
    data: settled,
    symbol: "none",
    silent: true,
    connectNulls: false,
    lineStyle: { color: stroke, width: 1.5 },
    ...(area
      ? {
          areaStyle: {
            color: {
              type: "linear",
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: stroke },
                { offset: 1, color: "transparent" },
              ],
            },
            opacity: 0.16,
          },
        }
      : {}),
    z: 2,
  });

  if (hasPartial) {
    series.push({
      id: "partial",
      type: "line",
      data: values.map((value, index) =>
        index >= partialIndex - 1 ? value : null,
      ),
      symbol: "none",
      silent: true,
      connectNulls: false,
      lineStyle: { color: stroke, width: 1.5, type: PARTIAL_LINE_DASH },
      z: 2,
    });
  }

  const lastIndex = lastFiniteIndex(values);
  // Bucket-aligned data lets showTip target the partial tail as well as the
  // settled line. Each scrub only changes emphasis, never the series layout.
  series.unshift({
    id: "dot",
    type: "scatter",
    data: values.map((value, index) => ({
      value: [index, value],
      itemStyle: { opacity: index === lastIndex ? 1 : 0 },
    })),
    silent: true,
    symbolSize: 5,
    itemStyle: { color: stroke, borderColor: tokens.card, borderWidth: 1 },
    emphasis: { scale: false, itemStyle: { opacity: 1 } },
    z: 3,
  });

  return {
    ...microBase(),
    ...(scrubbable
      ? {
          tooltip: {
            trigger: "axis",
            showContent: false,
            triggerOn: "none",
            axisPointer: {
              ...orchardAxisPointer(tokens),
              label: { show: false },
              animation: false,
            },
          },
          axisPointer: { triggerOn: "none" },
        }
      : {}),
    grid: MICRO_GRID,
    xAxis: hiddenCategoryAxis(n, false),
    yAxis: hiddenValueAxis({ scale: true }),
    series,
  };
}

export interface SparseSparkLineOptionInput {
  points: readonly { date: string; x: number; value: number }[];
  date: string;
  cursorX?: number;
  tokens: ChartTokens;
  color?: string;
}

/**
 * Sparse calendar-axis sparkline: dashed line connecting actual observations
 * positioned at `[0..100]`, active dot highlighted, optional shared cursor line.
 */
export function sparseSparkLineOption({
  points,
  date,
  cursorX,
  tokens,
  color,
}: SparseSparkLineOptionInput): EChartsCoreOption {
  const stroke = tokens.resolveColor(color ?? "var(--chart-1)");
  return {
    ...microBase(),
    grid: { left: 4, right: 4, top: 4, bottom: 4 },
    xAxis: { type: "value", min: 0, max: 100, show: false },
    yAxis: hiddenValueAxis({ scale: true }),
    series: [
      {
        id: "sparse",
        type: "line",
        silent: true,
        symbol: "circle",
        data: points.map((point) => ({
          value: [point.x, point.value],
          symbolSize: point.date === date ? 7 : 4,
        })),
        itemStyle: { color: stroke },
        lineStyle: { color: stroke, type: "dashed", width: 1.5 },
        markLine:
          cursorX === undefined
            ? undefined
            : {
                silent: true,
                symbol: "none",
                label: { show: false },
                lineStyle: {
                  color: tokens.foregroundStrong,
                  opacity: 0.4,
                  type: "solid",
                  width: 1,
                },
                data: [{ xAxis: cursorX }],
              },
      },
    ],
  };
}

export interface SparkBarsOptionInput {
  values: readonly (number | null)[];
  tokens: ChartTokens;
  /** How a negative bucket reads; defaults to a spend series. */
  polarity?: ValuePolarity;
  /** Index of an in-progress bucket: faded with a dashed outline. A bar
   * sparkline's `values` are bucket-aligned, so this also marks the bucket. */
  partialIndex?: number | null;
  /** Optional horizontal median tick. */
  p50?: number | null;
  color?: string;
}

/**
 * A compact bar sparkline: honest zero line, polarity-colored negatives, the
 * current (or cursor) bucket at full strength, and a faded, dashed partial
 * bucket. A missing bucket draws nothing; a true zero sits on the zero line.
 */
export function sparkBarsOption({
  values,
  tokens,
  polarity = "expense",
  partialIndex,
  p50,
  color,
}: SparkBarsOptionInput): EChartsCoreOption {
  const fill = tokens.resolveColor(color ?? "var(--chart-1)");
  const negative =
    polarity === "cashflow" ? tokens.destructive : tokens.positive;
  const n = values.length;
  const data = values.map((value, index) => {
    if (!finite(value)) return { value: null };
    const hue = value < 0 ? negative : fill;
    if (index === partialIndex) {
      return {
        value,
        itemStyle: {
          color: tokens.card,
          borderColor: hue,
          borderWidth: 1,
          borderType: [2, 1.5],
          opacity: 0.55,
        },
      };
    }
    return {
      value,
      itemStyle: { color: hue, opacity: 0.45 },
    };
  });
  const lines: Record<string, unknown>[] = [
    {
      yAxis: 0,
      lineStyle: {
        color: tokens.resolveColor("var(--hairline-strong)"),
        width: 1,
        type: "solid",
      },
    },
  ];
  if (finite(p50)) {
    lines.push({
      yAxis: p50,
      lineStyle: { color: tokens.mutedForeground, width: 1, type: [2, 2] },
    });
  }
  return {
    ...microBase(),
    grid: MICRO_GRID,
    xAxis: hiddenCategoryAxis(n, true),
    yAxis: hiddenValueAxis(),
    series: [
      {
        id: "value",
        type: "bar",
        data,
        silent: true,
        emphasis: { itemStyle: { opacity: 1 } },
        barCategoryGap: "20%",
        barMinHeight: 1,
        markLine: {
          silent: true,
          symbol: "none",
          label: { show: false },
          data: lines,
        },
      },
    ],
  };
}

export interface BulletOptionInput {
  /** Settled actual. */
  actual: number;
  /** Committed (projected) amount stacked after the actual, hatched. */
  committed?: number | null;
  /** Expected pace to date: a strong vertical tick. */
  pace?: number | null;
  /** Budget or target: a quiet dashed tick. */
  target?: number | null;
  /** Axis maximum; defaults to the largest mark plus headroom. */
  max?: number | null;
  tokens: ChartTokens;
  color?: string;
}

/** Axis maximum for a bullet: explicit, else 5% headroom over every mark. */
export function bulletMax({
  actual,
  committed,
  pace,
  target,
  max,
}: Pick<
  BulletOptionInput,
  "actual" | "committed" | "pace" | "target" | "max"
>) {
  if (finite(max) && max > 0) return max;
  const marks = [
    Math.max(0, actual) + Math.max(0, committed ?? 0),
    pace ?? 0,
    target ?? 0,
  ].filter(finite);
  const peak = Math.max(0, ...marks);
  return peak > 0 ? peak * 1.05 : 1;
}

/**
 * A horizontal bullet: settled actual fill, hatched committed segment, a
 * strong pace tick and a dashed target tick on a recessed track.
 */
export function bulletBarOption(input: BulletOptionInput): EChartsCoreOption {
  const { actual, committed, pace, target, tokens, color } = input;
  const fill = tokens.resolveColor(color ?? "var(--chart-1)");
  const max = bulletMax(input);
  const ticks: Record<string, unknown>[] = [];
  if (finite(pace)) {
    ticks.push({
      xAxis: pace,
      lineStyle: { color: tokens.foreground, width: 2, type: "solid" },
    });
  }
  if (finite(target)) {
    ticks.push({
      xAxis: target,
      lineStyle: { color: tokens.mutedForeground, width: 1, type: [2, 2] },
    });
  }
  return {
    ...microBase(),
    grid: { left: 1, right: 1, top: 2, bottom: 2, containLabel: false },
    xAxis: hiddenValueAxis({ min: 0, max }),
    yAxis: { type: "category", show: false, data: ["value"] },
    series: [
      {
        id: "actual",
        type: "bar",
        stack: "bullet",
        data: [Math.max(0, actual)],
        silent: true,
        barWidth: "100%",
        showBackground: true,
        backgroundStyle: {
          color: tokens.resolveColor("var(--secondary)"),
          borderColor: tokens.border,
          borderWidth: 1,
          borderRadius: 3,
        },
        itemStyle: { color: fill, borderRadius: [2, 0, 0, 2] },
        markLine: {
          silent: true,
          symbol: "none",
          label: { show: false },
          data: ticks,
        },
      },
      {
        id: "committed",
        type: "bar",
        stack: "bullet",
        data: [Math.max(0, committed ?? 0)],
        silent: true,
        barWidth: "100%",
        itemStyle: {
          ...patternedItemStyle(fill, "hatch", tokens),
          borderWidth: 0,
        },
      },
    ],
  };
}

export interface RangePillOptionInput {
  min: number;
  max: number;
  /** Normal band or IQR low edge. */
  low?: number | null;
  /** Normal band or IQR high edge. */
  high?: number | null;
  p50?: number | null;
  /** The current value; a dot, destructive when outside the band. */
  value?: number | null;
  tokens: ChartTokens;
  color?: string;
}

/** Whether a value falls outside its normal band. */
export function outsideBand(
  value: number | null | undefined,
  low: number | null | undefined,
  high: number | null | undefined,
) {
  if (!finite(value)) return false;
  if (finite(low) && finite(high))
    return value < Math.min(low, high) || value > Math.max(low, high);
  if (finite(low) && value < low) return true;
  if (finite(high) && value > high) return true;
  return false;
}

/**
 * A min–max track with a shaded normal band, a median tick, and the current
 * value's dot. Values are shifted so the track starts at the axis origin.
 */
export function rangePillOption({
  min,
  max,
  low,
  high,
  p50,
  value,
  tokens,
  color,
}: RangePillOptionInput): EChartsCoreOption {
  const lo = Math.min(min, max);
  const span = Math.abs(max - min) || 1;
  const at = (v: number) => Math.min(span, Math.max(0, v - lo));
  const fill = tokens.resolveColor(color ?? "var(--chart-1)");
  const warn = outsideBand(value, low, high);
  const hasBand = finite(low) && finite(high);
  const series: Record<string, unknown>[] = [
    {
      id: "track",
      type: "bar",
      data: [span],
      silent: true,
      barWidth: 4,
      barGap: "-100%",
      itemStyle: {
        color: tokens.resolveColor("var(--secondary)"),
        borderColor: tokens.border,
        borderWidth: 1,
        borderRadius: 999,
      },
      z: 1,
      ...(finite(p50)
        ? {
            markLine: {
              silent: true,
              symbol: "none",
              label: { show: false },
              lineStyle: {
                color: tokens.mutedForeground,
                width: 1.5,
                type: "solid",
              },
              data: [{ xAxis: at(p50) }],
            },
          }
        : {}),
    },
  ];
  if (hasBand) {
    const a = at(Math.min(low, high));
    const b = at(Math.max(low, high));
    series.push(
      {
        id: "band-base",
        type: "bar",
        stack: "band",
        data: [a],
        silent: true,
        barWidth: 4,
        barGap: "-100%",
        itemStyle: { color: "transparent" },
        z: 2,
      },
      {
        id: "band",
        type: "bar",
        stack: "band",
        data: [b - a],
        silent: true,
        barWidth: 4,
        barGap: "-100%",
        itemStyle: { color: fill, opacity: 0.28, borderRadius: 999 },
        z: 2,
      },
    );
  }
  if (finite(value)) {
    const dot = warn ? tokens.destructive : fill;
    series.push({
      id: "value",
      type: "scatter",
      data: [[at(value), 0]],
      silent: true,
      symbolSize: 8,
      itemStyle: { color: dot, borderColor: tokens.card, borderWidth: 1.5 },
      z: 3,
    });
  }
  return {
    ...microBase(),
    grid: { left: 5, right: 5, top: 2, bottom: 2, containLabel: false },
    xAxis: hiddenValueAxis({ min: 0, max: span }),
    yAxis: { type: "category", show: false, data: [0] },
    series,
  };
}
