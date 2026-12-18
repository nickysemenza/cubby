import {
  PLOT_METRIC_BY_ID,
  type PlotQueryOutput,
  type PlotSeriesOut,
  type PlotUnit,
} from "@cubby/schemas/plot";

import {
  bandSeries,
  crossesZero,
  endValueLabel,
  importHorizonMarkArea,
  orchardAxisStyle,
  orchardBaseOption,
  orchardTooltipOption,
  patternedItemStyle,
  resolvePlotSeriesStyle,
  silentAxisTooltip,
  splitPartialLineSeries,
  tooltipRowsHtml,
  zeroLine,
  type ChartTokens,
  type SunroomPattern,
} from "~/lib/chart-theme";
import { formatPlainDate } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import type { EChartsCoreOption } from "~/ui/data-ink/echarts";

import { formatPlotAxisTick, formatPlotValue } from "./plot-format";
import {
  HORIZON_SERIES_ID,
  NET_TOTAL_SERIES_ID,
  PRIOR_TOTAL_SERIES_ID,
  ZERO_SERIES_ID,
  hasAnyFiniteValue,
  usesScaledYAxis,
  type EffectivePlotLayout,
} from "./plot-layout";
import { buildTrendlineSeries, type PlotTrendlineMode } from "./plot-trendline";

export type BreakdownDisplayMode = "amount" | "percent" | "trends";

export interface PlotSeriesStyle {
  color: string;
  pattern: SunroomPattern | null;
}

/** Resolve every series' Orchard style once per render (keyed by series id). */
export function resolveSeriesStyles(
  series: readonly PlotSeriesOut[],
  tokens: ChartTokens,
): Map<string, PlotSeriesStyle> {
  return new Map(series.map((s) => [s.id, resolvePlotSeriesStyle(s, tokens)]));
}

function styleOf(
  styles: ReadonlyMap<string, PlotSeriesStyle>,
  s: PlotSeriesOut,
  tokens: ChartTokens,
): PlotSeriesStyle {
  return styles.get(s.id) ?? resolvePlotSeriesStyle(s, tokens);
}

/** A running total draws as a filled line, never as bars. */
function isCumulativeMetric(s: Pick<PlotSeriesOut, "metric">): boolean {
  return PLOT_METRIC_BY_ID.get(s.metric)?.cumulative === true;
}

/** Bars for amounts and counts the catalog declares as bar charts. */
function prefersBars(s: Pick<PlotSeriesOut, "metric">): boolean {
  const chart = PLOT_METRIC_BY_ID.get(s.metric)?.defaultChart;
  return chart === "bar" || chart === "stacked_bar";
}

function chartGrid(opts: {
  left: number;
  right: number;
  top: number;
  bottom: number;
}) {
  return { ...opts, containLabel: false };
}

function chartAxisBase(tokens: ChartTokens) {
  const base = orchardAxisStyle(tokens);
  return {
    xAxis: { ...base, splitLine: { show: false } },
    yAxis: base,
  };
}

function bucketLabels(data: PlotQueryOutput): string[] {
  return data.buckets.map((b) => (b.isPartial ? `${b.label} *` : b.label));
}

function compareSuffix(data: PlotQueryOutput): string {
  return data.compare === "prior_year" ? "prior yr" : "prior";
}

/** Index of the first in-progress bucket, or null when every bucket is settled. */
export function partialBucketIndex(data: PlotQueryOutput): number | null {
  const index = data.buckets.findIndex((b) => b.isPartial);
  return index < 0 ? null : index;
}

/**
 * The first bucket not fully imported when `importedThrough` (a plain date)
 * falls inside the plotted range, else null.
 */
export function importHorizonIndex(
  data: PlotQueryOutput,
  importedThrough: string | null | undefined,
): number | null {
  if (!importedThrough || data.buckets.length === 0) return null;
  const index = data.buckets.findIndex((b) => b.end > importedThrough);
  if (index < 0) return null;
  // A horizon before the first bucket would hatch the whole chart: the window
  // simply predates nothing imported, so say nothing rather than guess.
  if (index === 0 && data.buckets[0]!.start > importedThrough) return null;
  return index;
}

/** "Dec 15" from a plain date. */
export function shortPlainDate(value: string): string {
  return formatPlainDate(value).replace(/, \d{4}$/, "");
}

/**
 * Invisible carrier series for chart-wide marks: the solid zero line and the
 * hatched import horizon. Neither is a plot series, so clicks ignore them.
 */
function chartMarks(opts: {
  data: PlotQueryOutput;
  tokens: ChartTokens;
  labels: readonly string[];
  zero: boolean;
  importHorizonDate?: string | null;
  yAxisIndex?: number;
}): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const common = {
    type: "line",
    data: [],
    silent: true,
    showSymbol: false,
    tooltip: { show: false },
    emphasis: { disabled: true },
    ...(opts.yAxisIndex !== undefined ? { yAxisIndex: opts.yAxisIndex } : {}),
  };
  if (opts.zero) {
    out.push({
      ...common,
      id: ZERO_SERIES_ID,
      markLine: zeroLine(opts.tokens),
    });
  }
  const horizon = importHorizonIndex(opts.data, opts.importHorizonDate);
  const lastKey = opts.labels.at(-1);
  const boundaryKey = horizon === null ? undefined : opts.labels[horizon];
  if (opts.importHorizonDate && boundaryKey && lastKey) {
    out.push({
      ...common,
      id: HORIZON_SERIES_ID,
      ...importHorizonMarkArea({
        boundaryKey,
        lastKey,
        label: `Imported ${shortPlainDate(opts.importHorizonDate)}`,
        tokens: opts.tokens,
      }),
    });
  }
  return out;
}

function allValues(series: readonly PlotSeriesOut[]): Array<number | null> {
  return series.flatMap((s) => s.values);
}

function buildTrendSeriesOption(opts: {
  id: string;
  name: string;
  yAxisIndex?: number;
  color: string;
  mode: Exclude<PlotTrendlineMode, "none">;
  values: Array<number | null>;
  endLabel?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    id: `${opts.id}__trend`,
    name: opts.name,
    type: "line",
    silent: true,
    ...(opts.yAxisIndex !== undefined ? { yAxisIndex: opts.yAxisIndex } : {}),
    smooth: opts.mode === "rolling" ? 0.25 : 0,
    showSymbol: false,
    connectNulls: false,
    z: 8,
    lineStyle: {
      color: opts.color,
      width: opts.mode === "rolling" ? 2.25 : 2,
      type: opts.mode === "linear" ? [6, 4] : "solid",
    },
    itemStyle: { color: opts.color },
    ...(opts.endLabel ? { endLabel: opts.endLabel } : {}),
    data: opts.values,
  };
}

function buildCompareLine(
  s: PlotSeriesOut,
  data: PlotQueryOutput,
  color: string,
  yAxisIndex?: number,
): Record<string, unknown> | null {
  if (!s.compareValues) return null;
  return {
    id: `${s.id}__compare`,
    name: `${s.label} (${compareSuffix(data)})`,
    type: "line",
    silent: true,
    ...(yAxisIndex !== undefined ? { yAxisIndex } : {}),
    smooth: 0.18,
    showSymbol: false,
    connectNulls: false,
    lineStyle: { color, width: 1.5, type: [4, 3], opacity: 0.65 },
    itemStyle: { color, opacity: 0.65 },
    data: s.compareValues,
  };
}

/** One plotted series (bar or line) plus its optional trend and compare twins. */
function buildSeriesEntries(
  s: PlotSeriesOut,
  opts: {
    data: PlotQueryOutput;
    tokens: ChartTokens;
    style: PlotSeriesStyle;
    trendline: PlotTrendlineMode;
    useBar: boolean;
    yAxisIndex?: number;
    barMaxWidth: number;
    showSymbols: boolean;
    /** Lanes keep a quiet fill under every line; overlays fill running totals only. */
    areaFill?: boolean;
    /** Name the latest value at the right edge of the primary line. */
    endLabel?: boolean;
  },
): Array<Record<string, unknown>> {
  const { data, tokens, style, trendline, useBar, yAxisIndex } = opts;
  const color = style.color;
  const patStyle = patternedItemStyle(
    color,
    style.pattern ?? undefined,
    tokens,
  );
  const trend = buildTrendlineSeries(s.values, trendline, data.granularity);
  const softened = trend !== null;
  const axis = yAxisIndex !== undefined ? { yAxisIndex } : {};
  const partial = partialBucketIndex(data);
  const format = (v: number) => formatPlotValue(v, s.unit, true);

  const out: Array<Record<string, unknown>> = useBar
    ? [
        {
          id: s.id,
          name: s.label,
          type: "bar",
          ...axis,
          barMaxWidth: opts.barMaxWidth,
          itemStyle: {
            ...patStyle,
            opacity: softened ? 0.35 : 1,
            borderRadius: [2, 2, 0, 0],
          },
          // The partial bucket fades and outlines, like a dashed line tail.
          data: s.values.map((v, bi) => ({
            value: v,
            itemStyle:
              bi === partial
                ? {
                    opacity: softened ? 0.24 : 0.55,
                    borderColor: color,
                    borderWidth: 1,
                    borderType: "dashed",
                  }
                : undefined,
          })),
        },
      ]
    : splitPartialLineSeries(s.values, partial, {
        id: s.id,
        name: s.label,
        type: "line",
        ...axis,
        smooth: softened ? 0.1 : 0.18,
        showSymbol: !softened && opts.showSymbols,
        symbolSize: 5,
        connectNulls: false,
        lineStyle: {
          color,
          width: softened ? 1.25 : 2,
          opacity: softened ? 0.35 : 1,
        },
        itemStyle: { color, opacity: softened ? 0.45 : 1 },
        areaStyle:
          opts.areaFill || isCumulativeMetric(s)
            ? { color, opacity: softened ? 0.04 : 0.1 }
            : undefined,
        ...(opts.endLabel && !softened
          ? { endLabel: endValueLabel(tokens, format, color) }
          : {}),
      });

  if (trend && trendline !== "none") {
    out.push(
      buildTrendSeriesOption({
        id: s.id,
        name: `${s.label} (${trend.label})`,
        yAxisIndex,
        color,
        mode: trendline,
        values: trend.values,
        endLabel:
          opts.endLabel && trendline === "rolling"
            ? endValueLabel(tokens, format, color)
            : undefined,
      }),
    );
  }
  const compare = buildCompareLine(s, data, color, yAxisIndex);
  if (compare) out.push(compare);
  return out;
}

/**
 * Two series drawn as one envelope (p50–p90, min–max): the low series keeps
 * its line, the high series becomes the band's top edge.
 */
export interface PlotBandPair {
  lowMetric: PlotSeriesOut["metric"];
  highMetric: PlotSeriesOut["metric"];
}

export interface PlotMainOptionInput {
  data: PlotQueryOutput;
  /** Drawn series: rollups removed, remainder optionally hidden. */
  plotted: readonly PlotSeriesOut[];
  layout: EffectivePlotLayout;
  breakdownMode: BreakdownDisplayMode;
  tokens: ChartTokens;
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  seriesById: ReadonlyMap<string, PlotSeriesOut>;
  trendline: PlotTrendlineMode;
  primaryUnit: PlotUnit;
  negativeKeys: ReadonlySet<string>;
  averageLine: { value: number; label: string } | null;
  yAxisInterval?: number;
  donutCenterLabel?: string;
  /** Dashed prior-period total per bucket (breakdown amount mode). */
  compareTotal: readonly (number | null)[] | null;
  /** Solid net total per bucket when credits separate net from the stack top. */
  netTotal: readonly (number | null)[] | null;
  /** Last imported day; buckets past it draw a hatched horizon. */
  importHorizonDate?: string | null;
  /** Overlay envelopes such as p50–p90. */
  bandPairs?: readonly PlotBandPair[];
}

function buildDonutOption(input: PlotMainOptionInput): EChartsCoreOption {
  const { plotted, tokens, styles, seriesById, primaryUnit } = input;
  const base = orchardBaseOption(tokens);
  const positive = plotted
    .filter((s) => (s.total ?? 0) > 0)
    .map((s) => {
      const style = styleOf(styles, s, tokens);
      return {
        name: s.label,
        value: s.total ?? 0,
        seriesId: s.id,
        itemStyle: {
          ...patternedItemStyle(
            style.color,
            style.pattern ?? undefined,
            tokens,
          ),
          borderRadius: 4,
        },
      };
    });
  const grandTotal = positive.reduce((sum, item) => sum + item.value, 0);
  const centerSubtitle =
    input.donutCenterLabel ??
    (primaryUnit === "currency_cents" || primaryUnit === "usd"
      ? "Total spend"
      : "Total");
  return {
    ...base,
    tooltip: {
      ...orchardTooltipOption(tokens),
      trigger: "item",
      formatter: (params: {
        name?: string;
        value?: number;
        percent?: number;
        data?: { seriesId?: string };
      }) => {
        const match = params.data?.seriesId
          ? seriesById.get(params.data.seriesId)
          : undefined;
        const style = match ? styles.get(match.id) : undefined;
        return tooltipRowsHtml(
          null,
          [
            {
              label: params.name ?? "",
              value: formatPlotValue(params.value ?? 0, primaryUnit),
              color: style?.color ?? tokens.mutedForeground,
              pattern: style?.pattern ?? undefined,
              detail: `${formatCount(params.percent ?? 0, 1)}%`,
            },
          ],
          tokens,
        );
      },
    },
    series: [
      {
        type: "pie",
        radius: ["54%", "80%"],
        center: ["50%", "50%"],
        padAngle: 1.5,
        itemStyle: { borderRadius: 4 },
        label: { show: false },
        labelLine: { show: false },
        emphasis: { scale: true, scaleSize: 4 },
        data: positive,
      },
    ],
    graphic: [
      {
        type: "text",
        left: "center",
        top: "43%",
        style: {
          text: formatPlotValue(grandTotal, primaryUnit, true),
          fill: tokens.foregroundStrong,
          font: `500 20px ${tokens.fontMono}`,
          textAlign: "center",
        },
      },
      {
        type: "text",
        left: "center",
        top: "54%",
        style: {
          text: centerSubtitle,
          fill: tokens.mutedForeground,
          font: `500 11px ${tokens.fontSans}`,
          textAlign: "center",
        },
      },
    ],
  };
}

function buildScatterOption(input: PlotMainOptionInput): EChartsCoreOption {
  const { data, plotted, tokens, styles } = input;
  const base = orchardBaseOption(tokens);
  const axis = chartAxisBase(tokens);
  const sX = plotted[0]!;
  const sY = plotted[1]!;
  const points = data.buckets.flatMap((bucket, i) => {
    const x = sX.values[i];
    const y = sY.values[i];
    if (x === null || x === undefined || y === null || y === undefined) {
      return [];
    }
    return [{ value: [x, y], name: bucket.label, bucketIndex: i }];
  });
  const nameTextStyle = {
    color: tokens.mutedForeground,
    fontFamily: tokens.fontSans,
    fontSize: 11,
  };
  return {
    ...base,
    grid: chartGrid({ left: 60, right: 24, top: 20, bottom: 42 }),
    tooltip: {
      ...orchardTooltipOption(tokens),
      trigger: "item",
      formatter: (params: { name?: string; value?: [number, number] }) => {
        const [x, y] = params.value ?? [0, 0];
        return tooltipRowsHtml(
          params.name ?? "",
          [
            { label: sX.label, value: formatPlotValue(x, sX.unit) },
            { label: sY.label, value: formatPlotValue(y, sY.unit) },
          ],
          tokens,
        );
      },
    },
    xAxis: {
      ...axis.xAxis,
      type: "value",
      name: sX.label,
      nameLocation: "middle",
      nameGap: 26,
      nameTextStyle,
      axisLabel: {
        ...axis.xAxis.axisLabel,
        formatter: (v: number) => formatPlotAxisTick(v, sX.unit),
      },
    },
    yAxis: {
      ...axis.yAxis,
      type: "value",
      name: sY.label,
      nameTextStyle,
      axisLabel: {
        ...axis.yAxis.axisLabel,
        formatter: (v: number) => formatPlotAxisTick(v, sY.unit),
      },
    },
    series: [
      {
        type: "scatter",
        symbolSize: 10,
        itemStyle: {
          color: styleOf(styles, sX, tokens).color,
          opacity: 0.85,
        },
        data: points,
      },
    ],
  };
}

function buildNormalizedOption(input: PlotMainOptionInput): EChartsCoreOption {
  const { data, plotted, tokens, styles } = input;
  const base = orchardBaseOption(tokens);
  const axis = chartAxisBase(tokens);
  const eSeries = plotted.map((s) => {
    const baseVal = s.values.find(
      (v): v is number => v !== null && v !== 0 && Number.isFinite(v),
    );
    const color = styleOf(styles, s, tokens).color;
    return {
      id: s.id,
      name: s.label,
      type: "line",
      smooth: 0.18,
      showSymbol: data.buckets.length <= 24,
      symbolSize: 5,
      connectNulls: false,
      lineStyle: { color, width: 2 },
      itemStyle: { color },
      data: s.values.map((v) =>
        v !== null && baseVal
          ? Math.round((v / Math.abs(baseVal)) * 1000) / 10
          : null,
      ),
    };
  });
  return {
    ...base,
    grid: chartGrid({ left: 52, right: 18, top: 18, bottom: 28 }),
    tooltip: silentAxisTooltip(tokens),
    xAxis: { ...axis.xAxis, type: "category", data: bucketLabels(data) },
    yAxis: {
      ...axis.yAxis,
      type: "value",
      axisLabel: {
        ...axis.yAxis.axisLabel,
        formatter: (v: number) => `${v}`,
      },
    },
    series: eSeries.flatMap((series) =>
      splitPartialLineSeries(series.data, partialBucketIndex(data), series),
    ),
  };
}

function buildBreakdownOption(input: PlotMainOptionInput): EChartsCoreOption {
  const {
    data,
    plotted,
    tokens,
    styles,
    primaryUnit,
    negativeKeys,
    averageLine,
  } = input;
  const labels = bucketLabels(data);
  const partial = partialBucketIndex(data);
  const base = orchardBaseOption(tokens);
  const axis = chartAxisBase(tokens);
  const isPercent = input.breakdownMode === "percent";
  const isTrends = input.breakdownMode === "trends";
  const isNegatedSeries = (s: PlotSeriesOut) =>
    s.breakdownKey !== null && negativeKeys.has(s.breakdownKey);

  const positiveColSums = data.buckets.map((_, bi) =>
    plotted.reduce((sum, s) => {
      if (isNegatedSeries(s)) return sum;
      return sum + Math.max(0, s.values[bi] ?? 0);
    }, 0),
  );

  const eSeries: Array<Record<string, unknown>> = plotted.map((s, idx) => {
    const style = styleOf(styles, s, tokens);
    const isNegated = isNegatedSeries(s);
    const patStyle = patternedItemStyle(
      style.color,
      style.pattern ?? undefined,
      tokens,
    );

    if (isTrends) {
      return {
        id: s.id,
        name: s.label,
        type: "line",
        smooth: 0.15,
        showSymbol: data.buckets.length <= 18,
        symbolSize: 5,
        connectNulls: false,
        lineStyle: {
          color: style.color,
          width: s.role === "named" ? 2.2 : 1.5,
          type: style.pattern ? "dashed" : "solid",
        },
        itemStyle: { color: style.color },
        data: s.values,
      };
    }

    if (isPercent) {
      return {
        id: s.id,
        name: s.label,
        type: "bar",
        stack: "pct",
        barMaxWidth: 38,
        itemStyle: { ...patStyle, borderRadius: [1, 1, 0, 0] },
        data: s.values.map((v, bi) => {
          if (isNegated) return 0;
          const denom = positiveColSums[bi] ?? 0;
          if (denom <= 0 || v === null || v <= 0) return 0;
          return Math.round((v / denom) * 1000) / 10;
        }),
      };
    }

    // Signed stacking: positive values stack above 0, negatives (and
    // `negativeKeys`) stack below 0.
    const secondaryInk = tokens.resolveColor("var(--foreground-secondary)");
    return {
      id: s.id,
      name: s.label,
      type: "bar",
      stack: "total",
      stackStrategy: "samesign",
      barMaxWidth: 38,
      itemStyle: {
        ...patStyle,
        borderRadius: isNegated ? [0, 0, 1, 1] : [1, 1, 0, 0],
      },
      ...(idx === 0 && averageLine
        ? {
            markLine: {
              silent: true,
              symbol: ["none", "none"],
              lineStyle: { color: secondaryInk, type: [4, 3], width: 1.5 },
              label: {
                show: true,
                position: "insideEndTop",
                formatter: averageLine.label,
                color: secondaryInk,
                fontFamily: tokens.fontMono,
                fontSize: 11,
                backgroundColor: tokens.card,
                padding: [1, 4],
              },
              data: [{ yAxis: averageLine.value }],
            },
          }
        : {}),
      data: s.values.map((v, bi) => ({
        value:
          v === null || v === undefined ? null : isNegated ? -Math.abs(v) : v,
        itemStyle:
          bi === partial
            ? {
                opacity: 0.55,
                borderColor: style.color,
                borderWidth: 1,
                borderType: "dashed",
              }
            : undefined,
      })),
    };
  });

  if (input.compareTotal && !isPercent && !isTrends) {
    const compareColor = tokens.mutedForeground;
    eSeries.push({
      id: PRIOR_TOTAL_SERIES_ID,
      name:
        data.compare === "prior_year"
          ? "Prior year total"
          : "Prior period total",
      type: "line",
      silent: true,
      smooth: 0.15,
      showSymbol: false,
      z: 9,
      lineStyle: { color: compareColor, width: 1.5, type: [4, 3] },
      itemStyle: { color: compareColor },
      data: [...input.compareTotal],
    });
  }
  const netFormat = (v: number) => formatPlotValue(v, primaryUnit, true);
  if (input.netTotal && !isPercent && !isTrends) {
    eSeries.push({
      id: NET_TOTAL_SERIES_ID,
      name: "Net total",
      type: "line",
      silent: true,
      smooth: 0.15,
      symbol: "circle",
      symbolSize: 4,
      z: 10,
      lineStyle: { color: tokens.foregroundStrong, width: 1.5, type: "solid" },
      itemStyle: {
        color: tokens.card,
        borderColor: tokens.foregroundStrong,
        borderWidth: 1.5,
      },
      endLabel: endValueLabel(tokens, netFormat),
      data: [...input.netTotal],
    });
  }

  const drawn = isTrends
    ? eSeries.flatMap((series) =>
        splitPartialLineSeries(
          series.data as Array<number | null>,
          partial,
          series,
        ),
      )
    : eSeries;
  drawn.push(
    ...chartMarks({
      data,
      tokens,
      labels,
      zero:
        !isPercent &&
        (negativeKeys.size > 0 || crossesZero(allValues(plotted))),
      importHorizonDate: isPercent ? null : input.importHorizonDate,
    }),
  );

  return {
    ...base,
    grid: chartGrid({
      left: 58,
      right: input.netTotal && !isPercent && !isTrends ? 64 : 18,
      top: 18,
      bottom: 28,
    }),
    tooltip: silentAxisTooltip(tokens),
    xAxis: { ...axis.xAxis, type: "category", data: labels },
    yAxis: {
      ...axis.yAxis,
      type: "value",
      minInterval: !isPercent && primaryUnit === "count" ? 1 : undefined,
      interval: !isPercent ? input.yAxisInterval : undefined,
      max: isPercent ? 100 : undefined,
      axisLabel: {
        ...axis.yAxis.axisLabel,
        formatter: (v: number) => {
          if (isPercent) return `${v}%`;
          const tickVal = negativeKeys.size > 0 && v < 0 ? Math.abs(v) : v;
          return formatPlotAxisTick(tickVal, primaryUnit);
        },
      },
    },
    series: drawn,
  };
}

/** Overlay (default): dual Y-axis when two units are present, dashed compare twins. */
function buildOverlayOption(input: PlotMainOptionInput): EChartsCoreOption {
  const { data, plotted, tokens, styles } = input;
  const base = orchardBaseOption(tokens);
  const axis = chartAxisBase(tokens);
  const labels = bucketLabels(data);
  const distinctUnits = [...new Set(plotted.map((s) => s.unit))];
  const yAxes = distinctUnits.slice(0, 2).map((unit, idx) => ({
    ...axis.yAxis,
    type: "value",
    scale: usesScaledYAxis(unit),
    minInterval: unit === "count" ? 1 : undefined,
    interval: idx === 0 ? input.yAxisInterval : undefined,
    position: idx === 0 ? "left" : "right",
    splitLine: idx === 0 ? axis.yAxis.splitLine : { show: false },
    axisLabel: {
      ...axis.yAxis.axisLabel,
      formatter: (v: number) => formatPlotAxisTick(v, unit),
    },
  }));
  const axisOf = (s: PlotSeriesOut) =>
    Math.min(1, Math.max(0, distinctUnits.indexOf(s.unit)));

  const pairs = (input.bandPairs ?? []).flatMap((pair) => {
    const low = plotted.find((s) => s.metric === pair.lowMetric);
    const high = plotted.find((s) => s.metric === pair.highMetric);
    return low && high && low.unit === high.unit ? [{ low, high }] : [];
  });
  const bandEdges = new Set(pairs.map((pair) => pair.high.id));
  const lines = plotted.filter((s) => !bandEdges.has(s.id));

  const eSeries: Array<Record<string, unknown>> = [];
  for (const { low, high } of pairs) {
    const yAxisIndex = axisOf(low);
    eSeries.push(
      ...bandSeries({
        name: `${low.label}–${high.label}`,
        low: low.values,
        high: high.values,
        color: styleOf(styles, high, tokens).color,
        tokens,
        stackId: high.id,
      }).map((series) => ({ ...series, yAxisIndex })),
    );
  }
  for (const s of lines) {
    eSeries.push(
      ...buildSeriesEntries(s, {
        data,
        tokens,
        style: styleOf(styles, s, tokens),
        trendline: input.trendline,
        useBar: lines.length === 1 && prefersBars(s) && !isCumulativeMetric(s),
        yAxisIndex: axisOf(s),
        barMaxWidth: 36,
        showSymbols: data.buckets.length <= 24,
        endLabel: lines.length === 1 || s === lines[0],
      }),
    );
  }
  eSeries.push(
    ...chartMarks({
      data,
      tokens,
      labels,
      zero: crossesZero(allValues(lines)),
      importHorizonDate: input.importHorizonDate,
    }),
  );

  return {
    ...base,
    grid: chartGrid({
      left: 58,
      right: yAxes.length > 1 ? 58 : 64,
      top: 18,
      bottom: 28,
    }),
    tooltip: silentAxisTooltip(tokens),
    xAxis: { ...axis.xAxis, type: "category", data: labels },
    yAxis: yAxes.length === 1 ? yAxes[0] : yAxes,
    series: eSeries,
  };
}

/** The single-canvas ECharts option for every layout except `lanes`. */
export function buildPlotMainOption(
  input: PlotMainOptionInput,
): EChartsCoreOption {
  switch (input.layout) {
    case "donut":
      return buildDonutOption(input);
    case "scatter":
      return input.plotted.length >= 2
        ? buildScatterOption(input)
        : buildOverlayOption(input);
    case "normalized":
      return buildNormalizedOption(input);
    case "breakdown":
      return buildBreakdownOption(input);
    case "lanes":
    case "overlay":
      return buildOverlayOption(input);
  }
}

/** One aligned ECharts option per synced lane (one series per lane). */
export function buildPlotLaneOptions(input: {
  data: PlotQueryOutput;
  plotted: readonly PlotSeriesOut[];
  tokens: ChartTokens;
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  trendline: PlotTrendlineMode;
  importHorizonDate?: string | null;
}): EChartsCoreOption[] {
  const { data, plotted, tokens, styles, trendline } = input;
  const base = orchardBaseOption(tokens);
  const axis = chartAxisBase(tokens);
  const labels = bucketLabels(data);
  const lastNonEmptyIdx = lastNonEmptyLaneIndex(plotted);

  return plotted.map((s, idx) => {
    const isLast = idx === lastNonEmptyIdx;
    return {
      ...base,
      grid: chartGrid({
        left: 56,
        right: 20,
        top: 10,
        bottom: isLast ? 24 : 8,
      }),
      tooltip: silentAxisTooltip(tokens),
      xAxis: {
        ...axis.xAxis,
        type: "category",
        data: labels,
        axisLabel: { ...axis.xAxis.axisLabel, show: isLast },
      },
      yAxis: {
        ...axis.yAxis,
        type: "value",
        scale: usesScaledYAxis(s.unit),
        minInterval: s.unit === "count" ? 1 : undefined,
        splitNumber: 3,
        axisLabel: {
          ...axis.yAxis.axisLabel,
          formatter: (v: number) => formatPlotAxisTick(v, s.unit),
        },
      },
      series: [
        ...buildSeriesEntries(s, {
          data,
          tokens,
          style: styleOf(styles, s, tokens),
          trendline,
          useBar: prefersBars(s) && !isCumulativeMetric(s),
          barMaxWidth: 28,
          showSymbols: false,
          areaFill: true,
        }),
        ...chartMarks({
          data,
          tokens,
          labels,
          zero: crossesZero(s.values),
          importHorizonDate: input.importHorizonDate,
        }),
      ],
    };
  });
}

/** Index of the last lane with data; it carries the shared x-axis labels. */
export function lastNonEmptyLaneIndex(
  plotted: readonly PlotSeriesOut[],
): number {
  let last = plotted.length - 1;
  for (let i = plotted.length - 1; i >= 0; i--) {
    if (hasAnyFiniteValue([plotted[i]!])) {
      last = i;
      break;
    }
  }
  return last;
}
