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

import {
  formatPlotAxisTick,
  formatPlotDelta,
  formatPlotValue,
  plotUnitLabel,
} from "./plot-format";
import {
  HORIZON_SERIES_ID,
  NET_TOTAL_SERIES_ID,
  PRIOR_TOTAL_SERIES_ID,
  ZERO_SERIES_ID,
  canUseShareLayout,
  hasAnyFiniteValue,
  type EffectivePlotLayout,
} from "./plot-layout";
import { readSeriesBucketMeta } from "./plot-readout";
import {
  DEFAULT_PLOT_GAP_MODE,
  findInternalGaps,
  findSingleInternalGaps,
  findTrendGapBridges,
  isGapBridgeEligible,
  isolatedReadingMarks,
  isModeledTrendMetric,
  resolveYAxisScale,
  type FocusBounds,
  type PlotGapMode,
  type PlotScaleMode,
} from "./plot-scale";
import {
  buildTrendlineSeries,
  type BuiltTrendlineSeries,
  type PlotTrendlineMode,
} from "./plot-trendline";
import { resolveSeriesDisplay, type SeriesDisplay } from "./series-display";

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

/** True when a series renders as bars rather than a line in overlay/lanes. */
export function isBarSeriesForPlot(s: Pick<PlotSeriesOut, "metric">): boolean {
  return prefersBars(s) && !isCumulativeMetric(s);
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
function partialBucketIndex(data: PlotQueryOutput): number | null {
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
  const boundaryKey = horizon === null ? undefined : opts.labels[horizon];
  if (opts.importHorizonDate && boundaryKey) {
    out.push({
      ...common,
      id: HORIZON_SERIES_ID,
      ...importHorizonMarkArea({
        boundaryKey,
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

function buildGapBridgeSeries(opts: {
  series: PlotSeriesOut;
  color: string;
  gapMode: Exclude<PlotGapMode, "open">;
  yAxisIndex?: number;
  dimmed: boolean;
  softened: boolean;
}): Record<string, unknown> | null {
  const gaps =
    opts.gapMode === "bridge_single"
      ? findSingleInternalGaps(opts.series.values)
      : findInternalGaps(opts.series.values);
  if (gaps.length === 0) return null;
  const baseOpacity = opts.dimmed ? 0.1 : opts.softened ? 0.28 : 0.48;
  const width = opts.softened ? 1.25 : 1.5;
  return {
    id: `${opts.series.id}__gap_bridge`,
    name: `${opts.series.label} (gap approx)`,
    type: "line",
    data: [],
    silent: true,
    showSymbol: false,
    tooltip: { show: false },
    emphasis: { disabled: true },
    ...(opts.yAxisIndex !== undefined ? { yAxisIndex: opts.yAxisIndex } : {}),
    markLine: {
      silent: true,
      symbol: ["none", "none"],
      animation: false,
      label: { show: false },
      data: gaps.map((gap) => [
        {
          coord: [gap.prevIndex, gap.prevValue],
          lineStyle: {
            color: opts.color,
            width,
            type: gap.span === 1 ? [3, 3] : [2, 4],
            opacity: gap.span === 1 ? baseOpacity : baseOpacity * 0.85,
          },
        },
        { coord: [gap.nextIndex, gap.nextValue] },
      ]),
    },
  };
}

function buildTrendGapBridgeSeries(opts: {
  series: PlotSeriesOut;
  trendValues: readonly (number | null)[];
  color: string;
  gapMode: Exclude<PlotGapMode, "open">;
  yAxisIndex?: number;
  dimmed: boolean;
}): Record<string, unknown> | null {
  const bridges = findTrendGapBridges(
    opts.series.values,
    opts.trendValues,
    opts.gapMode,
  );
  if (bridges.length === 0) return null;
  return {
    id: `${opts.series.id}__trend_gap_bridge`,
    name: `${opts.series.label} (trend gap approx)`,
    type: "line",
    data: [],
    silent: true,
    showSymbol: false,
    tooltip: { show: false },
    emphasis: { disabled: true },
    z: 7,
    ...(opts.yAxisIndex !== undefined ? { yAxisIndex: opts.yAxisIndex } : {}),
    markLine: {
      silent: true,
      symbol: ["none", "none"],
      animation: false,
      lineStyle: {
        color: opts.color,
        width: 1.75,
        type: [4, 4],
        opacity: opts.dimmed ? 0.12 : 0.55,
      },
      label: { show: false },
      data: bridges.map((bridge) => [
        { coord: [bridge.prevIndex, bridge.prevValue] },
        { coord: [bridge.nextIndex, bridge.nextValue] },
      ]),
    },
  };
}

function buildTrendSeriesOption(opts: {
  id: string;
  name: string;
  yAxisIndex?: number;
  color: string;
  tokens: ChartTokens;
  mode: Exclude<PlotTrendlineMode, "none">;
  values: Array<number | null>;
  partial: number | null;
  endLabel?: Record<string, unknown>;
  dimmed?: boolean;
}): Array<Record<string, unknown>> {
  const opacity = opts.dimmed ? 0.15 : 1;
  const base = {
    id: `${opts.id}__trend`,
    name: opts.name,
    type: "line",
    silent: true,
    ...(opts.yAxisIndex !== undefined ? { yAxisIndex: opts.yAxisIndex } : {}),
    smooth: opts.mode === "rolling" ? 0.2 : 0,
    showSymbol: false,
    symbol: "circle",
    symbolSize: 7,
    connectNulls: false,
    z: 8,
    lineStyle: {
      color: opts.color,
      width: opts.mode === "rolling" ? 2.25 : 2,
      type: opts.mode === "linear" ? [6, 4] : "solid",
      opacity,
    },
    itemStyle: {
      color: opts.color,
      borderColor: opts.tokens.card,
      borderWidth: 2,
      opacity,
    },
    ...(opts.endLabel && !opts.dimmed ? { endLabel: opts.endLabel } : {}),
  };
  if (opts.mode === "linear") {
    return [{ ...base, data: opts.values }];
  }
  return splitPartialLineSeries(opts.values, opts.partial, base).map(
    (segment, segIdx) => ({
      ...segment,
      markPoint:
        segIdx === 0
          ? isolatedReadingMarks(opts.values, opts.color, {
              opacity,
              haloColor: opts.tokens.card,
              symbolSize: 6,
              z: 9,
            })
          : undefined,
    }),
  );
}

function buildCompareLine(
  s: PlotSeriesOut,
  data: PlotQueryOutput,
  color: string,
  yAxisIndex?: number,
  dimmed?: boolean,
): Record<string, unknown> | null {
  if (!s.compareValues) return null;
  const opacity = dimmed ? 0.1 : 0.65;
  return {
    id: `${s.id}__compare`,
    name: `${s.label} (${compareSuffix(data)})`,
    type: "line",
    silent: true,
    ...(yAxisIndex !== undefined ? { yAxisIndex } : {}),
    smooth: 0,
    showSymbol: false,
    connectNulls: false,
    lineStyle: { color, width: 1.5, type: [4, 3], opacity },
    itemStyle: { color, opacity },
    data: s.compareValues,
  };
}

function buildFocusExtremeMarkPoint(opts: {
  series: PlotSeriesOut;
  focusInfo: FocusBounds | null | undefined;
  color: string;
  tokens: ChartTokens;
  dimmed: boolean;
}) {
  const { series, focusInfo, color, tokens, dimmed } = opts;
  if (!focusInfo || focusInfo.outOfBoundsPoints.length === 0) return undefined;
  const matches = focusInfo.outOfBoundsPoints.filter(
    (pt) => pt.seriesId === series.id,
  );
  if (matches.length === 0) return undefined;
  return {
    silent: true,
    animation: false,
    clip: false,
    symbol: "triangle",
    symbolSize: 8,
    data: matches.map((pt) => {
      const above = pt.side === "above";
      const formatted = formatPlotValue(pt.value, series.unit, true);
      return {
        name: `${series.label} extreme`,
        coord: [pt.bucketIndex, above ? focusInfo.max : focusInfo.min],
        value: pt.value,
        symbolRotate: above ? 0 : 180,
        itemStyle: {
          color: tokens.card,
          borderColor: color,
          borderWidth: 1.5,
          opacity: dimmed ? 0.25 : 1,
        },
        label: {
          show: true,
          position: above ? "top" : "bottom",
          distance: 3,
          formatter: `${above ? "↑" : "↓"} ${formatted}`,
          color: tokens.foregroundStrong,
          fontFamily: tokens.fontMono,
          fontSize: 10,
          backgroundColor: tokens.card,
          padding: [1, 3],
          borderRadius: 2,
          opacity: dimmed ? 0.25 : 1,
        },
      };
    }),
  };
}

/** One plotted series (bar or line) plus its optional trend, gap-bridge, and compare twins. */
function buildSeriesEntries(
  s: PlotSeriesOut,
  opts: {
    data: PlotQueryOutput;
    tokens: ChartTokens;
    style: PlotSeriesStyle;
    trendline: PlotTrendlineMode;
    gapMode?: PlotGapMode;
    showCompare?: boolean;
    dimmed?: boolean;
    useBar: boolean;
    yAxisIndex?: number;
    barMaxWidth: number;
    showSymbols: boolean;
    /** Lanes keep a quiet fill under every line; overlays fill running totals only. */
    areaFill?: boolean;
    /** Name the latest value at the right edge of the primary line. */
    endLabel?: boolean;
    /** Focus bounds for pinning visible edge markers when extremes sit outside the focused range. */
    focusInfo?: FocusBounds | null;
  },
): Array<Record<string, unknown>> {
  const { data, tokens, style, trendline, useBar, yAxisIndex } = opts;
  const dimmed = opts.dimmed ?? false;
  const color = style.color;
  const patStyle = patternedItemStyle(
    color,
    style.pattern ?? undefined,
    tokens,
  );
  // Avoid double smoothing series that are already modeled trend outputs.
  const effectiveTrendMode: PlotTrendlineMode =
    trendline === "rolling" && isModeledTrendMetric(s.metric)
      ? "none"
      : trendline;
  const trend = buildTrendlineSeries(
    s.values,
    effectiveTrendMode,
    data.granularity,
  );
  const softened = trend !== null;
  const axis = yAxisIndex !== undefined ? { yAxisIndex } : {};
  const partial = partialBucketIndex(data);
  const format = (v: number) => formatPlotValue(v, s.unit, true);

  const lineOpacity = dimmed ? 0.16 : softened ? 0.35 : 1;
  const barOpacity = dimmed ? 0.16 : softened ? 0.35 : 1;

  const focusMarkPoint = useBar
    ? undefined
    : buildFocusExtremeMarkPoint({
        series: s,
        focusInfo: opts.focusInfo,
        color,
        tokens,
        dimmed,
      });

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
            opacity: barOpacity,
            borderRadius: [4, 4, 2, 2],
          },
          emphasis: {
            focus: "self",
            itemStyle: {
              borderColor: tokens.foregroundStrong,
              borderWidth: 1.5,
            },
          },
          blur: {
            itemStyle: { opacity: 0.28 },
          },
          // The partial bucket fades and outlines, like a dashed line tail.
          data: s.values.map((v, bi) => ({
            value: v,
            itemStyle:
              bi === partial
                ? {
                    opacity: dimmed ? 0.12 : softened ? 0.24 : 0.55,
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
        // Draw straight segments by default; avoid interpolating curves over raw data.
        smooth: 0,
        // Keep markers for lone points and active hover points only.
        showSymbol: false,
        symbol: "circle",
        symbolSize: 7,
        connectNulls: false,
        lineStyle: {
          color,
          width: softened ? 1.25 : 2,
          opacity: lineOpacity,
        },
        itemStyle: {
          color,
          borderColor: tokens.card,
          borderWidth: 2,
          opacity: dimmed ? 0.18 : softened ? 0.6 : 1,
        },
        emphasis: {
          focus: "self",
          scale: true,
          lineStyle: { width: softened ? 2 : 3 },
          itemStyle: { opacity: dimmed ? 0.25 : 1 },
        },
        blur: {
          lineStyle: { opacity: 0.22 },
          itemStyle: { opacity: 0.22 },
          areaStyle: { opacity: 0.03 },
        },
        areaStyle:
          opts.areaFill || isCumulativeMetric(s)
            ? { color, opacity: dimmed ? 0.02 : softened ? 0.04 : 0.1 }
            : undefined,
        ...(opts.endLabel && !softened && !dimmed
          ? { endLabel: endValueLabel(tokens, format, color) }
          : {}),
      }).map((segment, segIdx) => ({
        ...segment,
        markPoint:
          segIdx === 0
            ? isolatedReadingMarks(s.values, color, {
                opacity: dimmed ? 0.22 : 1,
                haloColor: tokens.card,
                symbolSize: 7,
                z: 10,
                extremes: focusMarkPoint,
              })
            : undefined,
      }));

  const activeGapMode =
    opts.gapMode && opts.gapMode !== "open" && isGapBridgeEligible(s, useBar)
      ? opts.gapMode
      : null;

  if (activeGapMode) {
    const bridge = buildGapBridgeSeries({
      series: s,
      color,
      gapMode: activeGapMode,
      yAxisIndex,
      dimmed,
      softened,
    });
    if (bridge) out.push(bridge);
  }

  if (trend && effectiveTrendMode !== "none") {
    if (activeGapMode && effectiveTrendMode === "rolling") {
      const trendBridge = buildTrendGapBridgeSeries({
        series: s,
        trendValues: trend.values,
        color,
        gapMode: activeGapMode,
        yAxisIndex,
        dimmed,
      });
      if (trendBridge) out.push(trendBridge);
    }
    out.push(
      ...buildTrendSeriesOption({
        id: s.id,
        name: `${s.label} (${trend.label})`,
        yAxisIndex,
        color,
        tokens,
        mode: effectiveTrendMode,
        values: trend.values,
        partial,
        dimmed,
        endLabel:
          opts.endLabel && effectiveTrendMode === "rolling"
            ? endValueLabel(tokens, format, color)
            : undefined,
      }),
    );
  }
  if (opts.showCompare !== false) {
    const compare = buildCompareLine(s, data, color, yAxisIndex, dimmed);
    if (compare) out.push(compare);
  }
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

/**
 * Explicit shared Y-axis bounds applied across synchronized small-multiple panes
 * (and lanes) when compatible. Omitted on ordinary charts so default axis
 * behavior is unchanged.
 */
export interface PlotSharedYExtent {
  min: number;
  max: number;
  yAxisType: "value" | "log";
}

function canApplySharedYExtent(
  extent: PlotSharedYExtent | null | undefined,
  effectiveMode: PlotScaleMode,
  yAxisType: "value" | "log",
): extent is PlotSharedYExtent {
  if (!extent) return false;
  if (effectiveMode === "focus") return false;
  if (extent.yAxisType !== yAxisType) return false;
  if (yAxisType === "log" && (extent.min <= 0 || extent.max <= 0)) return false;
  return Number.isFinite(extent.min) && Number.isFinite(extent.max);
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
  /** Y-axis scale mode (linear, zero-based, positive-only log, or focus). */
  scaleMode?: PlotScaleMode;
  /** Gap display mode: open (default) or dashed connector across single missing buckets. */
  gapMode?: PlotGapMode;
  /** Render a rich floating numeric tooltip on time-series charts when explicitly enabled. */
  showFloatingTooltip?: boolean;
  /** Dim non-matching series so the user can isolate one series without changing totals. */
  isolatedSeriesId?: string | null;
  /** Per-series display overrides keyed by `requestId`. */
  seriesDisplay?: SeriesDisplay;
  /** Optional shared Y-axis bounds across synchronized small-multiple panes. */
  sharedYExtent?: PlotSharedYExtent | null;
}

/** Rich numeric tooltip for time-series charts when `showFloatingTooltip` is enabled. */
function buildAxisTooltipOption(opts: {
  data: PlotQueryOutput;
  plotted: readonly PlotSeriesOut[];
  tokens: ChartTokens;
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  trendline: PlotTrendlineMode;
  seriesDisplay?: SeriesDisplay;
  showFloatingTooltip?: boolean;
}): Record<string, unknown> {
  if (!opts.showFloatingTooltip) {
    return silentAxisTooltip(opts.tokens);
  }
  const trendsById = new Map<string, BuiltTrendlineSeries>();
  for (const s of opts.plotted) {
    const requested =
      opts.seriesDisplay?.[s.requestId]?.trendline ?? opts.trendline;
    if (requested === "none") continue;
    const mode =
      requested === "rolling" && isModeledTrendMetric(s.metric)
        ? "none"
        : requested;
    const built = buildTrendlineSeries(s.values, mode, opts.data.granularity);
    if (built) trendsById.set(s.id, built);
  }
  return {
    ...orchardTooltipOption(opts.tokens),
    trigger: "axis",
    formatter: (
      params: Array<{ dataIndex?: number }> | { dataIndex?: number },
    ) => {
      const first = Array.isArray(params) ? params[0] : params;
      const bi = first?.dataIndex;
      if (typeof bi !== "number") return "";
      const bucket = opts.data.buckets[bi];
      if (!bucket) return "";
      const span =
        bucket.start === bucket.end
          ? bucket.label
          : `${bucket.label} (${shortPlainDate(bucket.start)}–${shortPlainDate(bucket.end)})`;
      const heading = bucket.isPartial ? `${span} · partial` : span;

      const rows: Array<{
        label: string;
        value: string;
        color?: string;
        pattern?: SunroomPattern;
        detail?: string;
      }> = [];

      for (const s of opts.plotted) {
        const style = styleOf(opts.styles, s, opts.tokens);
        const raw = s.values[bi] ?? null;
        const allowCompare =
          opts.seriesDisplay?.[s.requestId]?.showCompare !== false;
        const compareVal =
          allowCompare && opts.data.compare !== "none"
            ? (s.compareValues?.[bi] ?? null)
            : null;
        const delta =
          compareVal !== null ? formatPlotDelta(raw, compareVal, s.unit) : null;
        const meta = readSeriesBucketMeta(s, bi);
        const details: string[] = [];
        if (compareVal !== null) {
          const cmpLabel = `${compareSuffix(opts.data)}: ${formatPlotValue(compareVal, s.unit, true)}`;
          details.push(delta ? `${cmpLabel} (${delta.text})` : cmpLabel);
        }
        if (meta.sampleCount !== null) {
          const base = `${formatCount(meta.sampleCount)} ${meta.sampleCount === 1 ? s.countNoun[0] : s.countNoun[1]}`;
          details.push(
            meta.eligibleCount !== null && meta.eligibleCount > 0
              ? `${base} / ${formatCount(meta.eligibleCount)}`
              : base,
          );
        }
        if (meta.quality && meta.quality !== "observed") {
          details.push(meta.quality);
        }

        rows.push({
          label: `${s.label} (${plotUnitLabel(s.unit)})`,
          value: raw == null ? "No data" : formatPlotValue(raw, s.unit),
          color: style.color,
          pattern: style.pattern ?? undefined,
          detail: details.length > 0 ? details.join(" · ") : undefined,
        });

        const trend = trendsById.get(s.id);
        const trendVal = trend?.values[bi] ?? null;
        if (trend && trendVal !== null) {
          const winCount = trend.sampleCounts?.[bi];
          const trendDetail =
            winCount !== undefined && trend.windowSize !== undefined
              ? `${formatCount(winCount)}/${formatCount(trend.windowSize)} buckets`
              : undefined;
          rows.push({
            label: `${s.label} · ${trend.label}`,
            value: formatPlotValue(trendVal, s.unit),
            color: style.color,
            detail: trendDetail,
          });
        }
      }

      return tooltipRowsHtml(heading, rows, opts.tokens);
    },
  };
}

function buildShareBarsOption(input: PlotMainOptionInput): EChartsCoreOption {
  const { plotted, tokens, styles, seriesById, primaryUnit, negativeKeys } =
    input;
  const base = orchardBaseOption(tokens);
  const axis = chartAxisBase(tokens);
  const positive = plotted
    .filter(
      (s) =>
        !(s.breakdownKey !== null && negativeKeys.has(s.breakdownKey)) &&
        (s.total ?? 0) > 0,
    )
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
          borderRadius: [0, 4, 4, 0],
        },
      };
    });
  const grandTotal = positive.reduce((sum, item) => sum + item.value, 0) || 1;
  return {
    ...base,
    grid: { left: 120, right: 64, top: 8, bottom: 20 },
    tooltip: {
      ...orchardTooltipOption(tokens),
      trigger: "item",
      formatter: (params: {
        name?: string;
        value?: number;
        data?: { seriesId?: string };
      }) => {
        const match = params.data?.seriesId
          ? seriesById.get(params.data.seriesId)
          : undefined;
        const style = match ? styles.get(match.id) : undefined;
        const val = params.value ?? 0;
        const pct = (val / grandTotal) * 100;
        return tooltipRowsHtml(
          null,
          [
            {
              label: params.name ?? "",
              value: formatPlotValue(val, primaryUnit),
              color: style?.color ?? tokens.mutedForeground,
              pattern: style?.pattern ?? undefined,
              detail: `${formatCount(pct, 1)}%`,
            },
          ],
          tokens,
        );
      },
    },
    xAxis: {
      ...axis.xAxis,
      type: "value",
      min: 0,
      splitNumber: 2,
      axisLabel: {
        ...axis.xAxis.axisLabel,
        formatter: (value: number) => formatPlotValue(value, primaryUnit, true),
      },
    },
    yAxis: {
      ...axis.yAxis,
      type: "category",
      inverse: true,
      data: positive.map((item) => item.name),
      splitLine: { show: false },
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        ...axis.yAxis.axisLabel,
        width: 108,
        overflow: "truncate",
      },
    },
    series: [
      {
        type: "bar",
        barMaxWidth: 20,
        emphasis: { focus: "self" },
        blur: { itemStyle: { opacity: 0.3 } },
        label: {
          show: true,
          position: "right",
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
          formatter: (params: { value?: number }) => {
            const val = Number(params.value ?? 0);
            return `${formatCount((val / grandTotal) * 100, 1)}%`;
          },
        },
        data: positive,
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
      scale: true,
      name: `${sX.label} (${plotUnitLabel(sX.unit)})`,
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
      scale: true,
      name: `${sY.label} (${plotUnitLabel(sY.unit)})`,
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

/** Resolve the first non-zero finite observation for explicit index=100 labeling. */
export function resolveNormalizedIndexBase(
  series: Pick<PlotSeriesOut, "values">,
  buckets: PlotQueryOutput["buckets"],
): { baseValue: number; baseIndex: number; baseLabel: string } | null {
  for (let i = 0; i < series.values.length; i++) {
    const v = series.values[i];
    if (v !== null && v !== undefined && v !== 0 && Number.isFinite(v)) {
      return {
        baseValue: v,
        baseIndex: i,
        baseLabel: buckets[i]?.label ?? String(i + 1),
      };
    }
  }
  return null;
}

function buildNormalizedOption(input: PlotMainOptionInput): EChartsCoreOption {
  const { data, plotted, tokens, styles, isolatedSeriesId } = input;
  const base = orchardBaseOption(tokens);
  const axis = chartAxisBase(tokens);
  const eSeries = plotted.map((s) => {
    const baseInfo = resolveNormalizedIndexBase(s, data.buckets);
    const color = styleOf(styles, s, tokens).color;
    const dimmed = Boolean(isolatedSeriesId && isolatedSeriesId !== s.id);
    const indexedValues = s.values.map((v) =>
      v !== null && baseInfo
        ? Math.round((v / Math.abs(baseInfo.baseValue)) * 1000) / 10
        : null,
    );
    return {
      id: s.id,
      name: s.label,
      type: "line",
      smooth: 0,
      showSymbol: false,
      symbol: "circle",
      symbolSize: 7,
      connectNulls: false,
      lineStyle: { color, width: 2, opacity: dimmed ? 0.16 : 1 },
      itemStyle: {
        color,
        borderColor: tokens.card,
        borderWidth: 2,
        opacity: dimmed ? 0.18 : 1,
      },
      emphasis: {
        focus: "self",
        scale: true,
        lineStyle: { width: 3 },
      },
      blur: {
        lineStyle: { opacity: 0.22 },
        itemStyle: { opacity: 0.22 },
      },
      data: indexedValues,
    };
  });
  const drawn = eSeries.flatMap((series) =>
    splitPartialLineSeries(series.data, partialBucketIndex(data), series).map(
      (segment, index) => ({
        ...segment,
        markPoint:
          index === 0
            ? isolatedReadingMarks(series.data, series.itemStyle.color, {
                opacity: series.itemStyle.opacity,
                haloColor: tokens.card,
                symbolSize: 7,
                z: 10,
              })
            : undefined,
      }),
    ),
  );
  // Explicit Index = 100 baseline reference line.
  drawn.push({
    id: "__index_base__",
    type: "line",
    data: [],
    silent: true,
    showSymbol: false,
    tooltip: { show: false },
    emphasis: { disabled: true },
    markLine: {
      silent: true,
      symbol: ["none", "none"],
      lineStyle: { color: tokens.border, type: [4, 3], width: 1 },
      label: {
        show: true,
        position: "insideEndTop",
        formatter: "Index 100",
        color: tokens.mutedForeground,
        fontFamily: tokens.fontMono,
        fontSize: 11,
      },
      data: [{ yAxis: 100 }],
    },
  } as unknown as (typeof drawn)[number]);
  return {
    ...base,
    grid: chartGrid({ left: 52, right: 18, top: 18, bottom: 28 }),
    tooltip: buildAxisTooltipOption({
      data,
      plotted,
      tokens,
      styles,
      trendline: "none",
      showFloatingTooltip: input.showFloatingTooltip,
    }),
    xAxis: { ...axis.xAxis, type: "category", data: bucketLabels(data) },
    yAxis: {
      ...axis.yAxis,
      type: "value",
      scale: true,
      axisLabel: {
        ...axis.yAxis.axisLabel,
        formatter: (v: number) => `${v}`,
      },
    },
    series: drawn,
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
  const isPercent =
    input.breakdownMode === "percent" &&
    canUseShareLayout(plotted, negativeKeys);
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
      const dimmed = Boolean(
        input.isolatedSeriesId && input.isolatedSeriesId !== s.id,
      );
      return {
        id: s.id,
        name: s.label,
        type: "line",
        smooth: 0,
        markPoint: isolatedReadingMarks(s.values, style.color, {
          opacity: dimmed ? 0.18 : 1,
          haloColor: tokens.card,
          symbolSize: 7,
          z: 10,
        }),
        showSymbol: false,
        symbol: "circle",
        symbolSize: 7,
        connectNulls: false,
        lineStyle: {
          color: style.color,
          width: s.role === "named" ? 2.2 : 1.5,
          type: style.pattern ? "dashed" : "solid",
          opacity: dimmed ? 0.16 : 1,
        },
        itemStyle: {
          color: style.color,
          borderColor: tokens.card,
          borderWidth: 2,
          opacity: dimmed ? 0.18 : 1,
        },
        emphasis: {
          focus: "self",
          scale: true,
          lineStyle: { width: 3 },
        },
        blur: {
          lineStyle: { opacity: 0.22 },
          itemStyle: { opacity: 0.22 },
        },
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
        itemStyle: {
          ...patStyle,
          borderRadius: [4, 4, 4, 4],
          borderColor: tokens.card,
          borderWidth: 1.5,
        },
        emphasis: {
          focus: "self",
          itemStyle: {
            borderColor: tokens.foregroundStrong,
            borderWidth: 1.5,
          },
        },
        blur: {
          itemStyle: { opacity: 0.28 },
        },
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
        borderRadius: [4, 4, 4, 4],
        borderColor: tokens.card,
        borderWidth: 1.5,
      },
      emphasis: {
        focus: "self",
        itemStyle: {
          borderColor: tokens.foregroundStrong,
          borderWidth: 1.5,
        },
      },
      blur: {
        itemStyle: { opacity: 0.28 },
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
      smooth: 0,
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
      smooth: 0,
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
    tooltip: buildAxisTooltipOption({
      data,
      plotted,
      tokens,
      styles,
      trendline: "none",
      showFloatingTooltip: input.showFloatingTooltip,
    }),
    xAxis: { ...axis.xAxis, type: "category", data: labels },
    yAxis: {
      ...axis.yAxis,
      type: "value",
      minInterval: !isPercent && primaryUnit === "count" ? 1 : undefined,
      interval: !isPercent ? input.yAxisInterval : undefined,
      min: isPercent
        ? input.sharedYExtent
          ? 0
          : undefined
        : canApplySharedYExtent(input.sharedYExtent, "auto", "value")
          ? input.sharedYExtent.min
          : undefined,
      max: isPercent
        ? 100
        : canApplySharedYExtent(input.sharedYExtent, "auto", "value")
          ? input.sharedYExtent.max
          : undefined,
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

/** Single-unit overlay with optional band envelopes, trendlines, and compare twins. */
function buildOverlayOption(input: PlotMainOptionInput): EChartsCoreOption {
  const { data, plotted, tokens, styles, isolatedSeriesId, primaryUnit } =
    input;
  const base = orchardBaseOption(tokens);
  const axis = chartAxisBase(tokens);
  const labels = bucketLabels(data);
  const unit = plotted[0]?.unit ?? primaryUnit;
  const pairs = (input.bandPairs ?? []).flatMap((pair) => {
    const low = plotted.find((s) => s.metric === pair.lowMetric);
    const high = plotted.find((s) => s.metric === pair.highMetric);
    return low && high && low.unit === high.unit ? [{ low, high }] : [];
  });
  const bandEdges = new Set(pairs.map((pair) => pair.high.id));
  const lines = plotted.filter((s) => !bandEdges.has(s.id));
  const barsPresent =
    lines.length === 1 &&
    prefersBars(lines[0]!) &&
    !isCumulativeMetric(lines[0]!);
  const sharedOverlayAxis = plotted.length > 1;
  const overlayScaleMode =
    !sharedOverlayAxis && plotted.length === 1
      ? (input.seriesDisplay?.[plotted[0]!.requestId]?.scaleMode ??
        input.scaleMode ??
        "auto")
      : (input.scaleMode ?? "auto");

  const resolvedScale = resolveYAxisScale({
    mode: overlayScaleMode,
    unit,
    seriesList: plotted,
    barsPresent,
  });
  const useSharedExtent = canApplySharedYExtent(
    input.sharedYExtent,
    resolvedScale.effectiveMode,
    resolvedScale.yAxisType,
  );
  const yAxis = {
    ...axis.yAxis,
    type: resolvedScale.yAxisType,
    scale: resolvedScale.scale,
    min: useSharedExtent ? input.sharedYExtent!.min : resolvedScale.min,
    max: useSharedExtent ? input.sharedYExtent!.max : resolvedScale.max,
    minInterval:
      resolvedScale.yAxisType === "value" && unit === "count" ? 1 : undefined,
    interval:
      resolvedScale.yAxisType === "value" ? input.yAxisInterval : undefined,
    position: "left",
    splitLine: axis.yAxis.splitLine,
    axisLabel: {
      ...axis.yAxis.axisLabel,
      formatter: (v: number) => formatPlotAxisTick(v, unit),
    },
  };

  const eSeries: Array<Record<string, unknown>> = [];
  for (const { low, high } of pairs) {
    eSeries.push(
      ...bandSeries({
        name: `${low.label}–${high.label}`,
        low: low.values,
        high: high.values,
        color: styleOf(styles, high, tokens).color,
        tokens,
        stackId: high.id,
      }),
    );
  }
  for (const s of lines) {
    const dimmed = Boolean(isolatedSeriesId && isolatedSeriesId !== s.id);
    const useBar =
      lines.length === 1 && prefersBars(s) && !isCumulativeMetric(s);
    const resolvedDisplay = resolveSeriesDisplay({
      series: s,
      display: input.seriesDisplay,
      panel: {
        trendline: input.trendline,
        gapMode: input.gapMode ?? DEFAULT_PLOT_GAP_MODE,
        scaleMode: input.scaleMode ?? "auto",
        compareMode: data.compare,
      },
      layout: "overlay",
      useBar,
      sharedOverlayAxis,
    });
    eSeries.push(
      ...buildSeriesEntries(s, {
        data,
        tokens,
        style: styleOf(styles, s, tokens),
        trendline: resolvedDisplay.trendline,
        gapMode: resolvedDisplay.gapMode,
        showCompare: resolvedDisplay.showCompare,
        dimmed,
        useBar,
        barMaxWidth: 36,
        showSymbols: false,
        endLabel: lines.length === 1 || s === lines[0],
        focusInfo: resolvedScale.focusInfo,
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
      right: 64,
      top: resolvedScale.focusInfo ? 26 : 18,
      bottom: resolvedScale.focusInfo ? 32 : 28,
    }),
    tooltip: buildAxisTooltipOption({
      data,
      plotted,
      tokens,
      styles,
      trendline: input.trendline,
      seriesDisplay: input.seriesDisplay,
      showFloatingTooltip: input.showFloatingTooltip,
    }),
    xAxis: { ...axis.xAxis, type: "category", data: labels },
    yAxis,
    series: eSeries,
  };
}

/** The single-canvas ECharts option for every layout except `lanes`. */
export function buildPlotMainOption(
  input: PlotMainOptionInput,
): EChartsCoreOption {
  switch (input.layout) {
    case "donut":
      if (canUseShareLayout(input.plotted, input.negativeKeys)) {
        return buildShareBarsOption(input);
      }
      return buildBreakdownOption({ ...input, breakdownMode: "amount" });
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
  scaleMode?: PlotScaleMode;
  gapMode?: PlotGapMode;
  seriesDisplay?: SeriesDisplay;
  showFloatingTooltip?: boolean;
  importHorizonDate?: string | null;
  sharedYExtent?: PlotSharedYExtent | null;
}): EChartsCoreOption[] {
  const { data, plotted, tokens, styles, trendline } = input;
  const base = orchardBaseOption(tokens);
  const axis = chartAxisBase(tokens);
  const labels = bucketLabels(data);
  const lastNonEmptyIdx = lastNonEmptyLaneIndex(plotted);

  return plotted.map((s, idx) => {
    const isLast = idx === lastNonEmptyIdx;
    const useBar = prefersBars(s) && !isCumulativeMetric(s);
    const resolvedDisplay = resolveSeriesDisplay({
      series: s,
      display: input.seriesDisplay,
      panel: {
        trendline,
        gapMode: input.gapMode ?? DEFAULT_PLOT_GAP_MODE,
        scaleMode: input.scaleMode ?? "auto",
        compareMode: data.compare,
      },
      layout: "lanes",
      useBar,
      sharedOverlayAxis: false,
    });
    const resolvedScale = resolveYAxisScale({
      mode: resolvedDisplay.effectiveScaleMode,
      unit: s.unit,
      seriesList: [s],
      barsPresent: useBar,
    });
    const useSharedExtent = canApplySharedYExtent(
      input.sharedYExtent,
      resolvedScale.effectiveMode,
      resolvedScale.yAxisType,
    );
    return {
      ...base,
      grid: chartGrid({
        left: 56,
        right: 20,
        top: resolvedScale.focusInfo ? 22 : 10,
        bottom: isLast ? 28 : resolvedScale.focusInfo ? 22 : 18,
      }),
      tooltip: buildAxisTooltipOption({
        data,
        plotted: [s],
        tokens,
        styles,
        trendline: resolvedDisplay.trendline,
        seriesDisplay: input.seriesDisplay,
        showFloatingTooltip: input.showFloatingTooltip,
      }),
      xAxis: {
        ...axis.xAxis,
        type: "category",
        data: labels,
        axisLabel: { ...axis.xAxis.axisLabel, show: isLast },
      },
      yAxis: {
        ...axis.yAxis,
        type: resolvedScale.yAxisType,
        scale: resolvedScale.scale,
        min: useSharedExtent ? input.sharedYExtent!.min : resolvedScale.min,
        max: useSharedExtent ? input.sharedYExtent!.max : resolvedScale.max,
        minInterval:
          resolvedScale.yAxisType === "value" && s.unit === "count"
            ? 1
            : undefined,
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
          trendline: resolvedDisplay.trendline,
          gapMode: resolvedDisplay.gapMode,
          showCompare: resolvedDisplay.showCompare,
          useBar,
          barMaxWidth: 28,
          showSymbols: false,
          areaFill: !resolvedScale.scale,
          focusInfo: resolvedScale.focusInfo,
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
