import {
  PLOT_METRIC_BY_ID,
  type PlotQueryOutput,
  type PlotSeriesOut,
  type PlotUnit,
} from "@cubby/schemas/plot";

import {
  escapeTooltipHtml,
  orchardAxisStyle,
  orchardBaseOption,
  orchardTooltipOption,
  patternedItemStyle,
  resolvePlotSeriesStyle,
  tooltipSwatchHtml,
  type ChartTokens,
  type SunroomPattern,
} from "~/lib/chart-theme";
import { formatCount } from "~/lib/number-format";
import type { EChartsCoreOption } from "~/ui/data-ink/echarts";

import { formatPlotAxisTick, formatPlotValue } from "./plot-format";
import {
  NET_TOTAL_SERIES_ID,
  PRIOR_TOTAL_SERIES_ID,
  baseSeriesId,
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

function buildTooltipFormatter(
  tokens: ChartTokens,
  formatVal: (v: number, seriesId?: string) => string,
  seriesById: ReadonlyMap<string, PlotSeriesOut>,
  styles: ReadonlyMap<string, PlotSeriesStyle>,
  overlayColors?: ReadonlyMap<string, string>,
) {
  return (raw: unknown) => {
    const items = (Array.isArray(raw) ? raw : [raw]) as Array<{
      axisValueLabel?: string;
      seriesId?: string;
      seriesName?: string;
      value?: number | { value?: number | null } | null;
      color?: string;
    }>;
    const header = escapeTooltipHtml(items[0]?.axisValueLabel ?? "");
    const lines = items
      .map((item) => {
        const v =
          typeof item.value === "object" && item.value !== null
            ? item.value.value
            : item.value;
        if (v === null || v === undefined || !Number.isFinite(v)) return null;
        const baseId = baseSeriesId(item.seriesId);
        const isAuxLine = baseId !== item.seriesId;
        const match = baseId ? seriesById.get(baseId) : undefined;
        const style = match ? styles.get(match.id) : undefined;
        const swatchColor =
          (item.seriesId && overlayColors?.get(item.seriesId)) ??
          style?.color ??
          (typeof item.color === "string"
            ? item.color
            : tokens.mutedForeground);
        const swatch = tooltipSwatchHtml(
          swatchColor,
          isAuxLine ? undefined : (style?.pattern ?? undefined),
        );
        return `<div style="display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:2px">
          <span style="display:flex;align-items:center;gap:6px">
            ${swatch}
            <span>${escapeTooltipHtml(item.seriesName ?? "")}</span>
          </span>
          <span style="font-family:${tokens.fontMono};font-variant-numeric:tabular-nums;font-weight:500">${escapeTooltipHtml(formatVal(v, item.seriesId))}</span>
        </div>`;
      })
      .filter(Boolean)
      .join("");
    return `<div style="font-weight:600;margin-bottom:4px">${header}</div>${lines}`;
  };
}

function buildTrendSeriesOption(opts: {
  id: string;
  name: string;
  yAxisIndex?: number;
  color: string;
  mode: Exclude<PlotTrendlineMode, "none">;
  values: Array<number | null>;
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
    markPartial: boolean;
    showSymbols: boolean;
    /** Lanes keep a quiet fill under every line; overlays fill running totals only. */
    areaFill?: boolean;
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

  const out: Array<Record<string, unknown>> = [
    useBar
      ? {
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
          data: opts.markPartial
            ? s.values.map((v, bi) => ({
                value: v,
                itemStyle: data.buckets[bi]?.isPartial
                  ? { opacity: softened ? 0.24 : 0.72 }
                  : undefined,
              }))
            : s.values,
        }
      : {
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
          data: s.values,
        },
  ];

  if (trend && trendline !== "none") {
    out.push(
      buildTrendSeriesOption({
        id: s.id,
        name: `${s.label} (${trend.label})`,
        yAxisIndex,
        color,
        mode: trendline,
        values: trend.values,
      }),
    );
  }
  const compare = buildCompareLine(s, data, color, yAxisIndex);
  if (compare) out.push(compare);
  return out;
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
        const swatch = tooltipSwatchHtml(
          style?.color ?? tokens.mutedForeground,
          style?.pattern ?? undefined,
        );
        const val = formatPlotValue(params.value ?? 0, primaryUnit);
        return `<div style="display:flex;align-items:center;gap:6px;font-weight:600;margin-bottom:2px">${swatch}<span>${escapeTooltipHtml(params.name ?? "")}</span></div><div style="font-family:${tokens.fontMono};font-variant-numeric:tabular-nums">${escapeTooltipHtml(val)} (${formatCount(params.percent ?? 0, 1)}%)</div>`;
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
        return `<div style="font-weight:600;margin-bottom:4px">${escapeTooltipHtml(params.name ?? "")}</div>
          <div>${escapeTooltipHtml(sX.label)}: <b>${escapeTooltipHtml(formatPlotValue(x, sX.unit))}</b></div>
          <div>${escapeTooltipHtml(sY.label)}: <b>${escapeTooltipHtml(formatPlotValue(y, sY.unit))}</b></div>`;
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
  const { data, plotted, tokens, styles, seriesById } = input;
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
    tooltip: {
      ...orchardTooltipOption(tokens),
      trigger: "axis",
      formatter: buildTooltipFormatter(
        tokens,
        (v) => formatCount(v, 1),
        seriesById,
        styles,
      ),
    },
    xAxis: { ...axis.xAxis, type: "category", data: bucketLabels(data) },
    yAxis: {
      ...axis.yAxis,
      type: "value",
      axisLabel: {
        ...axis.yAxis.axisLabel,
        formatter: (v: number) => `${v}`,
      },
    },
    series: eSeries,
  };
}

function buildBreakdownOption(input: PlotMainOptionInput): EChartsCoreOption {
  const {
    data,
    plotted,
    tokens,
    styles,
    seriesById,
    primaryUnit,
    negativeKeys,
    averageLine,
  } = input;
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
        itemStyle: data.buckets[bi]?.isPartial ? { opacity: 0.72 } : undefined,
      })),
    };
  });

  const overlayColors = new Map<string, string>();
  if (input.compareTotal && !isPercent && !isTrends) {
    const compareColor = tokens.mutedForeground;
    overlayColors.set(PRIOR_TOTAL_SERIES_ID, compareColor);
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
  if (input.netTotal && !isPercent && !isTrends) {
    overlayColors.set(NET_TOTAL_SERIES_ID, tokens.foregroundStrong);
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
      data: [...input.netTotal],
    });
  }

  return {
    ...base,
    grid: chartGrid({ left: 58, right: 18, top: 18, bottom: 28 }),
    tooltip: {
      ...orchardTooltipOption(tokens),
      trigger: "axis",
      axisPointer: { type: isTrends ? "line" : "shadow" },
      formatter: buildTooltipFormatter(
        tokens,
        (v, sid) => {
          if (isPercent) return `${formatCount(v, 1)}%`;
          const match = sid ? seriesById.get(sid) : undefined;
          const displayVal = match && isNegatedSeries(match) ? Math.abs(v) : v;
          return formatPlotValue(displayVal, primaryUnit);
        },
        seriesById,
        styles,
        overlayColors,
      ),
    },
    xAxis: { ...axis.xAxis, type: "category", data: bucketLabels(data) },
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
    series: eSeries,
  };
}

/** Overlay (default): dual Y-axis when two units are present, dashed compare twins. */
function buildOverlayOption(input: PlotMainOptionInput): EChartsCoreOption {
  const { data, plotted, tokens, styles, seriesById, primaryUnit } = input;
  const base = orchardBaseOption(tokens);
  const axis = chartAxisBase(tokens);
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

  const eSeries: Array<Record<string, unknown>> = [];
  for (const s of plotted) {
    const yAxisIndex = Math.min(1, Math.max(0, distinctUnits.indexOf(s.unit)));
    eSeries.push(
      ...buildSeriesEntries(s, {
        data,
        tokens,
        style: styleOf(styles, s, tokens),
        trendline: input.trendline,
        useBar:
          plotted.length === 1 && prefersBars(s) && !isCumulativeMetric(s),
        yAxisIndex,
        barMaxWidth: 36,
        markPartial: true,
        showSymbols: data.buckets.length <= 24,
      }),
    );
  }

  return {
    ...base,
    grid: chartGrid({
      left: 58,
      right: yAxes.length > 1 ? 58 : 18,
      top: 18,
      bottom: 28,
    }),
    tooltip: {
      ...orchardTooltipOption(tokens),
      trigger: "axis",
      formatter: buildTooltipFormatter(
        tokens,
        (v, sid) => {
          const id = baseSeriesId(sid);
          const match = id ? seriesById.get(id) : undefined;
          return formatPlotValue(v, match?.unit ?? primaryUnit);
        },
        seriesById,
        styles,
      ),
    },
    xAxis: { ...axis.xAxis, type: "category", data: bucketLabels(data) },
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
  seriesById: ReadonlyMap<string, PlotSeriesOut>;
  trendline: PlotTrendlineMode;
}): EChartsCoreOption[] {
  const { data, plotted, tokens, styles, seriesById, trendline } = input;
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
        right: 16,
        top: 10,
        bottom: isLast ? 24 : 8,
      }),
      tooltip: {
        ...orchardTooltipOption(tokens),
        trigger: "axis",
        formatter: buildTooltipFormatter(
          tokens,
          (v) => formatPlotValue(v, s.unit),
          seriesById,
          styles,
        ),
      },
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
      series: buildSeriesEntries(s, {
        data,
        tokens,
        style: styleOf(styles, s, tokens),
        trendline,
        useBar: prefersBars(s) && !isCumulativeMetric(s),
        barMaxWidth: 28,
        markPartial: false,
        showSymbols: false,
        areaFill: true,
      }),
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
