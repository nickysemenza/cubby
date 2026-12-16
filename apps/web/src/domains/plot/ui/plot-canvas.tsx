import type {
  PlotLayoutMode,
  PlotQueryOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";
import { type ReactNode, useId, useMemo, useState } from "react";

import {
  escapeTooltipHtml,
  orchardAxisStyle,
  orchardBaseOption,
  orchardTooltipOption,
  patternedItemStyle,
  tooltipSwatchHtml,
  useChartTokens,
  type ChartTokens,
} from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import {
  ChartCard,
  ChartSwatch,
  LineSwatch,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import {
  EChart,
  type EChartClickEvent,
  type EChartsCoreOption,
} from "~/ui/data-ink/echarts";
import { Picker } from "~/ui/forms/picker";
import { DownloadIcon } from "~/ui/icons/download.gen";
import { MoreIcon } from "~/ui/icons/more.gen";
import { TableIcon } from "~/ui/icons/table.gen";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { EmptyState } from "~/ui/primitives/empty-state";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

import {
  downloadPlotCsv,
  formatPlotAxisTick,
  formatPlotDelta,
  formatPlotValue,
} from "./plot-format";
import { PLOT_METRIC_ICONS } from "./plot-icons";
import {
  buildTrendlineSeries,
  rollingWindowForGranularity,
  type PlotTrendlineMode,
} from "./plot-trendline";

function formatNumber(value: number, decimals = 0): string {
  return formatCount(value, decimals);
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

function chartTooltip(tokens: ChartTokens) {
  return orchardTooltipOption(tokens);
}

function buildTooltipFormatter(
  tokens: ChartTokens,
  formatVal: (v: number, seriesId?: string) => string,
  seriesById?: ReadonlyMap<string, PlotSeriesOut>,
  colorBySeriesId?: ReadonlyMap<string, string>,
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
        const isAuxLine =
          item.seriesId?.endsWith("__compare") ||
          item.seriesId?.endsWith("__trend");
        const baseId = item.seriesId?.replace(/__(?:compare|trend)$/, "");
        const matchSeries = baseId ? seriesById?.get(baseId) : undefined;
        const swatchCss =
          (item.seriesId && colorBySeriesId?.get(item.seriesId)) ??
          (matchSeries ? tokens.resolveColor(matchSeries.colorToken) : null) ??
          (typeof item.color === "string"
            ? item.color
            : tokens.mutedForeground);
        const swatch = tooltipSwatchHtml(
          swatchCss,
          isAuxLine ? undefined : (matchSeries?.pattern ?? undefined),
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

export type BreakdownDisplayMode = "amount" | "percent" | "trends";

export interface PlotCanvasProps {
  data: PlotQueryOutput;
  layout: PlotLayoutMode;
  title?: string;
  subtitle?: string;
  height?: number;
  /** Optional external breakdown mode control (e.g. from Finance › Spending). */
  breakdownMode?: BreakdownDisplayMode;
  onBreakdownModeChange?: (mode: BreakdownDisplayMode) => void;
  /** Optional trendline overlay mode for `lanes` and `overlay` layouts. */
  trendline?: PlotTrendlineMode;
  /** Default uncontrolled trendline mode when `trendline` is omitted (defaults to `"none"`). */
  defaultTrendline?: PlotTrendlineMode;
  onTrendlineChange?: (mode: PlotTrendlineMode) => void;
  /** Show the compact trendline toggle in the chart header (defaults to true on `lanes` and when `onTrendlineChange` is provided). */
  showTrendlineToggle?: boolean;
  /** Show the solid net total line on breakdown stacked bars when credits separate net from gross. */
  showNetLine?: boolean;
  /** Authoritative prior-period total per bucket to draw as a dashed comparison baseline on breakdown charts. */
  compareTotalValues?: readonly (number | null)[] | null;
  /** Hide non-pattern remainder series (`Other (n)`) from breakdown charts so top-N series can breathe. */
  hideRemainder?: boolean;
  /** Breakdown keys plotted below the zero line (e.g. `["awake"]` on Sleep) while formatted positive. */
  negativeKeys?: readonly string[];
  /** Optional horizontal average reference line. */
  averageLine?: { value: number; label: string } | null;
  /** Optional explicit Y-axis tick interval (e.g. `2` for 2-hour sleep ticks). */
  yAxisInterval?: number;
  /** Center subtitle inside donut rings (defaults to "Total spend" for currency, "Total" otherwise). */
  donutCenterLabel?: string;
  /** Custom empty-state heading & description when a query has no plottable data. */
  emptyMessage?: string;
  emptyDescription?: string;
  /** Optional footnote rendered quietly below the legend. */
  footnote?: ReactNode;
  /** Optional external ECharts group id to sync crosshairs across sibling cards. */
  connectGroup?: string;
  /** Called when a user clicks a bar/slice/point belonging to a series & bucket. */
  onSeriesClick?: (info: {
    series: PlotSeriesOut;
    bucketIndex: number | null;
  }) => void;
  /** Optional triage link action for hatched unresolved gap series (Uncategorized, Unknown carrier, No vendor). */
  onReviewGap?: (series: PlotSeriesOut) => void;
  /** Optional extra controls rendered in the chart header. */
  headerControls?: ReactNode;
  /** Optional footer slot inside ChartCard (e.g. Disclosure). */
  footer?: ReactNode;
  csvFilename?: string;
}

function resolveEffectiveLayout(
  requested: PlotLayoutMode,
  series: readonly PlotSeriesOut[],
): Exclude<PlotLayoutMode, "auto"> {
  if (series.length === 0) {
    return requested === "auto" ? "overlay" : requested;
  }
  const units = new Set(series.map((s) => s.unit));
  const requests = new Set(series.map((s) => s.requestId));
  const canStackAsSingleBreakdown = units.size === 1 && requests.size === 1;

  if (requested === "auto") {
    const hasBreakdown = series.some((s) => s.breakdownKey !== null);
    if (hasBreakdown && canStackAsSingleBreakdown) return "breakdown";
    if (
      units.size > 2 ||
      series.length >= 3 ||
      (hasBreakdown && !canStackAsSingleBreakdown)
    ) {
      return "lanes";
    }
    return "overlay";
  }

  // Never stack unlike units or independent requests onto one breakdown/donut axis.
  if ((requested === "breakdown" || requested === "donut") && units.size > 1) {
    return "lanes";
  }
  if (requested === "breakdown" && requests.size > 1) {
    return "lanes";
  }
  if (requested === "overlay" && units.size > 2) {
    return "lanes";
  }
  return requested;
}

function pearsonCorrelation(
  xs: readonly (number | null)[],
  ys: readonly (number | null)[],
): number | null {
  const pairs: Array<[number, number]> = [];
  const len = Math.min(xs.length, ys.length);
  for (let i = 0; i < len; i++) {
    const x = xs[i];
    const y = ys[i];
    if (x !== null && x !== undefined && y !== null && y !== undefined) {
      pairs.push([x, y]);
    }
  }
  if (pairs.length < 3) return null;
  const n = pairs.length;
  const meanX = pairs.reduce((s, p) => s + p[0], 0) / n;
  const meanY = pairs.reduce((s, p) => s + p[1], 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (const [x, y] of pairs) {
    const dx = x - meanX;
    const dy = y - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const den = Math.sqrt(denX * denY);
  if (den === 0) return null;
  return num / den;
}

function hasAnyFiniteValue(series: readonly PlotSeriesOut[]): boolean {
  return series.some((s) =>
    s.values.some((v) => v !== null && v !== undefined && Number.isFinite(v)),
  );
}

function usesScaledYAxis(unit: PlotSeriesOut["unit"]): boolean {
  return unit === "kilograms" || unit === "bpm" || unit === "ms";
}

function hasCurrentGapData(s: PlotSeriesOut): boolean {
  return (
    (s.count ?? 0) > 0 ||
    (s.total ?? 0) !== 0 ||
    s.values.some((v) => v !== null && v !== undefined && v !== 0)
  );
}

function formatSeriesUnitCount(s: PlotSeriesOut, count: number): string {
  const [singular, plural] =
    s.unit === "hours"
      ? ["night", "nights"]
      : s.metric.startsWith("spending_")
        ? ["expense", "expenses"]
        : s.metric.startsWith("shipments_")
          ? ["shipment", "shipments"]
          : ["record", "records"];
  return `${formatCount(count)} ${count === 1 ? singular : plural}`;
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

function buildLaneSeries(
  s: PlotSeriesOut,
  data: PlotQueryOutput,
  tokens: ChartTokens,
  trendline: PlotTrendlineMode,
): Array<Record<string, unknown>> {
  const color = tokens.resolveColor(s.colorToken);
  const patStyle = patternedItemStyle(
    s.colorToken,
    s.pattern ?? undefined,
    tokens,
  );
  const useBar =
    s.unit === "currency_cents" ||
    s.unit === "count" ||
    s.unit === "steps" ||
    s.unit === "hours" ||
    s.unit === "minutes" ||
    s.unit === "usd";
  const trend = buildTrendlineSeries(s.values, trendline, data.granularity);
  const softened = trend !== null;

  const seriesList: Array<Record<string, unknown>> = [
    useBar
      ? {
          id: s.id,
          name: s.label,
          type: "bar",
          barMaxWidth: 28,
          itemStyle: {
            ...patStyle,
            opacity: softened ? 0.35 : 1,
            borderRadius: [2, 2, 0, 0],
          },
          data: s.values,
        }
      : {
          id: s.id,
          name: s.label,
          type: "line",
          smooth: softened ? 0.1 : 0.18,
          showSymbol: false,
          connectNulls: false,
          lineStyle: {
            color,
            width: softened ? 1.25 : 2,
            opacity: softened ? 0.35 : 1,
          },
          itemStyle: { color, opacity: softened ? 0.45 : 1 },
          areaStyle: { color, opacity: softened ? 0.04 : 0.1 },
          data: s.values,
        },
  ];

  if (trend && trendline !== "none") {
    seriesList.push(
      buildTrendSeriesOption({
        id: s.id,
        name: trend.label,
        color,
        mode: trendline,
        values: trend.values,
      }),
    );
  }

  if (s.compareValues) {
    seriesList.push({
      id: `${s.id}__compare`,
      name: `${s.label} (${data.compare === "prior_year" ? "prior yr" : "prior"})`,
      type: "line",
      silent: true,
      smooth: 0.18,
      showSymbol: false,
      lineStyle: {
        color,
        width: 1.5,
        type: [4, 3],
        opacity: 0.6,
      },
      data: s.compareValues,
    });
  }

  return seriesList;
}

function buildOverlayEntry(
  s: PlotSeriesOut,
  opts: {
    yAxisIndex: number;
    useBar: boolean;
    data: PlotQueryOutput;
    tokens: ChartTokens;
    trendline: PlotTrendlineMode;
  },
): Array<Record<string, unknown>> {
  const { yAxisIndex, useBar, data, tokens, trendline } = opts;
  const color = tokens.resolveColor(s.colorToken);
  const patStyle = patternedItemStyle(
    s.colorToken,
    s.pattern ?? undefined,
    tokens,
  );
  const trend = buildTrendlineSeries(s.values, trendline, data.granularity);
  const softened = trend !== null;

  const out: Array<Record<string, unknown>> = [
    useBar
      ? {
          id: s.id,
          name: s.label,
          type: "bar",
          yAxisIndex,
          barMaxWidth: 36,
          itemStyle: {
            ...patStyle,
            opacity: softened ? 0.35 : 1,
            borderRadius: [3, 3, 0, 0],
          },
          data: s.values.map((v, bi) => ({
            value: v,
            itemStyle: data.buckets[bi]?.isPartial
              ? { opacity: softened ? 0.24 : 0.72 }
              : undefined,
          })),
        }
      : {
          id: s.id,
          name: s.label,
          type: "line",
          yAxisIndex,
          smooth: softened ? 0.1 : 0.18,
          showSymbol: !softened && data.buckets.length <= 24,
          symbolSize: 5,
          connectNulls: false,
          lineStyle: {
            color,
            width: softened ? 1.25 : 2,
            opacity: softened ? 0.35 : 1,
          },
          itemStyle: { color, opacity: softened ? 0.45 : 1 },
          areaStyle:
            s.metric === "spending_cumulative"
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

  if (s.compareValues) {
    out.push({
      id: `${s.id}__compare`,
      name: `${s.label} (${data.compare === "prior_year" ? "prior yr" : "prior"})`,
      type: "line",
      silent: true,
      yAxisIndex,
      smooth: 0.18,
      showSymbol: false,
      connectNulls: false,
      lineStyle: {
        color,
        width: 1.5,
        type: [4, 3],
        opacity: 0.65,
      },
      itemStyle: { color, opacity: 0.65 },
      data: s.compareValues,
    });
  }

  return out;
}

function TrendlineToggle({
  value,
  onChange,
  rollingLabel,
}: {
  value: PlotTrendlineMode;
  onChange: (mode: PlotTrendlineMode) => void;
  rollingLabel: string;
}) {
  return (
    <Picker
      mode="segmented"
      compact
      label="Trendline"
      value={value}
      onValueChange={(val) => val && onChange(val as PlotTrendlineMode)}
      options={[
        { value: "none", label: "Off" },
        { value: "rolling", label: rollingLabel },
        { value: "linear", label: "Linear" },
      ]}
    />
  );
}

export function PlotCanvas({
  data,
  layout,
  title,
  subtitle,
  height = 360,
  breakdownMode: controlledBreakdownMode,
  onBreakdownModeChange,
  trendline: controlledTrendline,
  defaultTrendline = "none",
  onTrendlineChange,
  showTrendlineToggle,
  showNetLine = false,
  compareTotalValues,
  hideRemainder = false,
  negativeKeys,
  averageLine = null,
  yAxisInterval,
  donutCenterLabel,
  emptyMessage = "No data in this window",
  emptyDescription = "Try widening the date range or selecting a different metric.",
  footnote,
  connectGroup: externalConnectGroup,
  onSeriesClick,
  onReviewGap,
  headerControls,
  footer,
  csvFilename,
}: PlotCanvasProps) {
  const tokens = useChartTokens();
  const [internalBreakdownMode, setInternalBreakdownMode] =
    useState<BreakdownDisplayMode>("amount");
  const [internalTrendline, setInternalTrendline] =
    useState<PlotTrendlineMode>(defaultTrendline);
  const [showPivotTable, setShowPivotTable] = useState(false);
  const internalConnectGroup = useId();
  const connectGroup = externalConnectGroup ?? internalConnectGroup;

  const breakdownMode = controlledBreakdownMode ?? internalBreakdownMode;
  const setBreakdownMode = onBreakdownModeChange ?? setInternalBreakdownMode;
  const trendline = controlledTrendline ?? internalTrendline;
  const setTrendline = onTrendlineChange ?? setInternalTrendline;

  const negativeKeySet = useMemo(
    () => new Set(negativeKeys ?? []),
    [negativeKeys],
  );

  // Filter out non-pattern `Other` when `hideRemainder` is enabled on breakdown.
  const plottedSeries = useMemo(() => {
    if (!hideRemainder) return data.series;
    return data.series.filter((s) => !(s.isRemainder && !s.pattern));
  }, [data.series, hideRemainder]);

  const effectiveLayout = resolveEffectiveLayout(layout, plottedSeries);
  const primaryUnit = plottedSeries[0]?.unit ?? data.series[0]?.unit ?? "count";
  const singleUnit = data.series.every((s) => s.unit === primaryUnit);

  const seriesById = useMemo(
    () => new Map(data.series.map((s) => [s.id, s])),
    [data.series],
  );

  // Determine whether signed stacking actually has negative segments separating net from stack top.
  const hasSignedDivergence = useMemo(() => {
    if (!showNetLine || effectiveLayout !== "breakdown") return false;
    return plottedSeries.some(
      (s) =>
        !(s.breakdownKey && negativeKeySet.has(s.breakdownKey)) &&
        s.values.some((v) => v !== null && v < 0),
    );
  }, [effectiveLayout, negativeKeySet, plottedSeries, showNetLine]);

  // Resolve prior-period total baseline for breakdown `$` mode.
  const resolvedCompareTotal = useMemo<(number | null)[] | null>(() => {
    if (effectiveLayout !== "breakdown" || breakdownMode !== "amount") {
      return null;
    }
    if (
      compareTotalValues &&
      compareTotalValues.length === data.buckets.length
    ) {
      return [...compareTotalValues];
    }
    if (
      !hideRemainder &&
      data.compare !== "none" &&
      data.series.length > 0 &&
      data.series.every(
        (s) =>
          s.compareValues && s.compareValues.length === data.buckets.length,
      )
    ) {
      return data.buckets.map((_, bi) => {
        let sum = 0;
        let hasAny = false;
        for (const s of data.series) {
          const val = s.compareValues?.[bi];
          if (val !== null && val !== undefined && Number.isFinite(val)) {
            sum += val;
            hasAny = true;
          }
        }
        return hasAny ? sum : null;
      });
    }
    return null;
  }, [
    breakdownMode,
    compareTotalValues,
    data.buckets,
    data.compare,
    data.series,
    effectiveLayout,
    hideRemainder,
  ]);

  // Negative slices excluded from donut (so we can explain honestly in the legend).
  const omittedDonutNegativeSum = useMemo(() => {
    if (effectiveLayout !== "donut") return 0;
    return plottedSeries
      .filter((s) => (s.total ?? 0) < 0)
      .reduce((sum, s) => sum + (s.total ?? 0), 0);
  }, [effectiveLayout, plottedSeries]);

  const positiveDonutCount = useMemo(() => {
    if (effectiveLayout !== "donut") return 0;
    return plottedSeries.filter((s) => (s.total ?? 0) > 0).length;
  }, [effectiveLayout, plottedSeries]);

  const summaryRows = useMemo<ChartRowsDatum[]>(() => {
    return data.series.map((s) => {
      const isReviewableGap =
        s.pattern === "hatch" && s.isRemainder && hasCurrentGapData(s);
      return {
        key: s.id,
        label: (
          <span className="inline-flex items-center gap-1.5">
            <span>{s.emoji ? `${s.emoji} ${s.label}` : s.label}</span>
            {isReviewableGap && onReviewGap ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onReviewGap(s);
                }}
                className="text-2xs font-medium text-link hover:underline"
              >
                Review ›
              </button>
            ) : null}
          </span>
        ),
        value: s.total,
        formatValue: !singleUnit
          ? (v) => formatPlotValue(v, s.unit)
          : undefined,
        color: s.colorToken,
        pattern: s.pattern ?? undefined,
        detail:
          s.count !== null
            ? formatSeriesUnitCount(s, s.count)
            : s.isRemainder
              ? "Reconciled remainder"
              : undefined,
        onSelect: onSeriesClick
          ? () => onSeriesClick({ series: s, bucketIndex: null })
          : undefined,
      };
    });
  }, [data.series, onReviewGap, onSeriesClick, singleUnit]);

  const mainOption = useMemo<EChartsCoreOption>(() => {
    const base = orchardBaseOption(tokens);
    const labels = data.buckets.map((b) =>
      b.isPartial ? `${b.label} *` : b.label,
    );
    const axis = chartAxisBase(tokens);

    if (effectiveLayout === "donut") {
      const positive = plottedSeries
        .filter((s) => (s.total ?? 0) > 0)
        .map((s) => {
          const itemStyle = patternedItemStyle(
            s.colorToken,
            s.pattern ?? undefined,
            tokens,
          );
          return {
            name: s.label,
            value: s.total ?? 0,
            seriesId: s.id,
            itemStyle: {
              ...itemStyle,
              borderRadius: 4,
            },
          };
        });
      const grandTotal = positive.reduce((sum, item) => sum + item.value, 0);
      const centerSubtitle =
        donutCenterLabel ??
        (primaryUnit === "currency_cents" || primaryUnit === "usd"
          ? "Total spend"
          : "Total");
      return {
        ...base,
        tooltip: {
          ...chartTooltip(tokens),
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
            const swatch = tooltipSwatchHtml(
              match
                ? tokens.resolveColor(match.colorToken)
                : tokens.mutedForeground,
              match?.pattern ?? undefined,
            );
            const val = formatPlotValue(params.value ?? 0, primaryUnit);
            return `<div style="display:flex;align-items:center;gap:6px;font-weight:600;margin-bottom:2px">${swatch}<span>${escapeTooltipHtml(params.name ?? "")}</span></div><div style="font-family:${tokens.fontMono};font-variant-numeric:tabular-nums">${escapeTooltipHtml(val)} (${formatNumber(params.percent ?? 0, 1)}%)</div>`;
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
            emphasis: {
              scale: true,
              scaleSize: 4,
            },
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

    if (effectiveLayout === "scatter" && plottedSeries.length >= 2) {
      const sX = plottedSeries[0]!;
      const sY = plottedSeries[1]!;
      const points = data.buckets.flatMap((bucket, i) => {
        const x = sX.values[i];
        const y = sY.values[i];
        if (x === null || x === undefined || y === null || y === undefined) {
          return [];
        }
        return [{ value: [x, y], name: bucket.label, bucketIndex: i }];
      });
      return {
        ...base,
        grid: chartGrid({ left: 60, right: 24, top: 20, bottom: 42 }),
        tooltip: {
          ...chartTooltip(tokens),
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
          nameTextStyle: {
            color: tokens.mutedForeground,
            fontFamily: tokens.fontSans,
            fontSize: 11,
          },
          axisLabel: {
            ...axis.xAxis.axisLabel,
            formatter: (v: number) => formatPlotAxisTick(v, sX.unit),
          },
        },
        yAxis: {
          ...axis.yAxis,
          type: "value",
          name: sY.label,
          nameTextStyle: {
            color: tokens.mutedForeground,
            fontFamily: tokens.fontSans,
            fontSize: 11,
          },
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
              color: tokens.resolveColor(sX.colorToken),
              opacity: 0.85,
            },
            data: points,
          },
        ],
      };
    }

    if (effectiveLayout === "normalized") {
      const eSeries = plottedSeries.map((s) => {
        const baseVal = s.values.find(
          (v): v is number => v !== null && v !== 0 && Number.isFinite(v),
        );
        const color = tokens.resolveColor(s.colorToken);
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
          ...chartTooltip(tokens),
          trigger: "axis",
          formatter: buildTooltipFormatter(
            tokens,
            (v) => formatNumber(v, 1),
            seriesById,
          ),
        },
        xAxis: { ...axis.xAxis, type: "category", data: labels },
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

    if (effectiveLayout === "breakdown") {
      const isPercent = breakdownMode === "percent";
      const isTrends = breakdownMode === "trends";

      const positiveColSums = data.buckets.map((_, bi) =>
        plottedSeries.reduce((sum, s) => {
          if (s.breakdownKey && negativeKeySet.has(s.breakdownKey)) return sum;
          return sum + Math.max(0, s.values[bi] ?? 0);
        }, 0),
      );

      const eSeries: Array<Record<string, unknown>> = plottedSeries.map(
        (s, seriesIdx) => {
          const color = tokens.resolveColor(s.colorToken);
          const isNegated =
            s.breakdownKey !== null && negativeKeySet.has(s.breakdownKey);
          const patStyle = patternedItemStyle(
            s.colorToken,
            s.pattern ?? undefined,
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
                color,
                width: s.isRemainder ? 1.5 : 2.2,
                type: s.pattern ? "dashed" : "solid",
              },
              itemStyle: { color },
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
                borderRadius: [1, 1, 0, 0],
              },
              data: s.values.map((v, bi) => {
                if (isNegated) return 0;
                const denom = positiveColSums[bi] ?? 0;
                if (denom <= 0 || v === null || v <= 0) return 0;
                return Math.round((v / denom) * 1000) / 10;
              }),
            };
          }

          // Signed stacking: positive values stack above 0, negative (and `negativeKeys`) stack below 0.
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
            ...(seriesIdx === 0 && averageLine
              ? {
                  markLine: {
                    silent: true,
                    symbol: ["none", "none"],
                    lineStyle: {
                      color: tokens.resolveColor("var(--foreground-secondary)"),
                      type: [4, 3],
                      width: 1.5,
                    },
                    label: {
                      show: true,
                      position: "insideEndTop",
                      formatter: averageLine.label,
                      color: tokens.resolveColor("var(--foreground-secondary)"),
                      fontFamily: tokens.fontMono,
                      fontSize: 11,
                      backgroundColor: tokens.card,
                      padding: [1, 4],
                    },
                    data: [{ yAxis: averageLine.value }],
                  },
                }
              : {}),
            data: s.values.map((v, bi) => {
              const plotted =
                v === null || v === undefined
                  ? null
                  : isNegated
                    ? -Math.abs(v)
                    : v;
              return {
                value: plotted,
                itemStyle: data.buckets[bi]?.isPartial
                  ? { opacity: 0.72 }
                  : undefined,
              };
            }),
          };
        },
      );

      const overlayColors = new Map<string, string>();

      // Dashed prior-period total baseline when compare is active on amount mode.
      if (resolvedCompareTotal && !isPercent && !isTrends) {
        const compareColor = tokens.mutedForeground;
        overlayColors.set("__prior_total__", compareColor);
        eSeries.push({
          id: "__prior_total__",
          name:
            data.compare === "prior_year"
              ? "Prior year total"
              : "Prior period total",
          type: "line",
          silent: true,
          smooth: 0.15,
          showSymbol: false,
          z: 9,
          lineStyle: {
            color: compareColor,
            width: 1.5,
            type: [4, 3],
          },
          itemStyle: { color: compareColor },
          data: resolvedCompareTotal,
        });
      }

      // Solid Net total line ONLY when negative credits separate net from the positive stack top.
      if (hasSignedDivergence && !isPercent && !isTrends) {
        const netValues = data.buckets.map((_, bi) =>
          plottedSeries.reduce((sum, s) => {
            if (s.breakdownKey && negativeKeySet.has(s.breakdownKey))
              return sum;
            return sum + (s.values[bi] ?? 0);
          }, 0),
        );
        overlayColors.set("__net_total__", tokens.foregroundStrong);
        eSeries.push({
          id: "__net_total__",
          name: "Net total",
          type: "line",
          silent: true,
          smooth: 0.15,
          symbol: "circle",
          symbolSize: 4,
          z: 10,
          lineStyle: {
            color: tokens.foregroundStrong,
            width: 1.5,
            type: "solid",
          },
          itemStyle: {
            color: tokens.card,
            borderColor: tokens.foregroundStrong,
            borderWidth: 1.5,
          },
          data: netValues,
        });
      }

      return {
        ...base,
        grid: chartGrid({ left: 58, right: 18, top: 18, bottom: 28 }),
        tooltip: {
          ...chartTooltip(tokens),
          trigger: "axis",
          axisPointer: { type: isTrends ? "line" : "shadow" },
          formatter: buildTooltipFormatter(
            tokens,
            (v, sid) => {
              if (isPercent) return `${formatNumber(v, 1)}%`;
              const match = sid ? seriesById.get(sid) : undefined;
              const displayVal =
                match?.breakdownKey && negativeKeySet.has(match.breakdownKey)
                  ? Math.abs(v)
                  : v;
              return formatPlotValue(displayVal, primaryUnit);
            },
            seriesById,
            overlayColors,
          ),
        },
        xAxis: { ...axis.xAxis, type: "category", data: labels },
        yAxis: {
          ...axis.yAxis,
          type: "value",
          minInterval: !isPercent && primaryUnit === "count" ? 1 : undefined,
          interval: !isPercent ? yAxisInterval : undefined,
          max: isPercent ? 100 : undefined,
          axisLabel: {
            ...axis.yAxis.axisLabel,
            formatter: (v: number) => {
              if (isPercent) return `${v}%`;
              const tickVal =
                negativeKeySet.size > 0 && v < 0 ? Math.abs(v) : v;
              return formatPlotAxisTick(tickVal, primaryUnit);
            },
          },
        },
        series: eSeries,
      };
    }

    // Default: `overlay` (supports dual Y-axis when 2 different units are present + dashed compare overlay)
    const distinctUnits = [...new Set(plottedSeries.map((s) => s.unit))];
    const yAxes = distinctUnits.slice(0, 2).map((unit, idx) => ({
      ...axis.yAxis,
      type: "value",
      scale: usesScaledYAxis(unit),
      minInterval: unit === "count" ? 1 : undefined,
      interval: idx === 0 ? yAxisInterval : undefined,
      position: idx === 0 ? "left" : "right",
      splitLine: idx === 0 ? axis.yAxis.splitLine : { show: false },
      axisLabel: {
        ...axis.yAxis.axisLabel,
        formatter: (v: number) => formatPlotAxisTick(v, unit),
      },
    }));

    const eSeries: Array<Record<string, unknown>> = [];
    for (const s of plottedSeries) {
      const yAxisIndex = Math.min(
        1,
        Math.max(0, distinctUnits.indexOf(s.unit)),
      );
      const useBar =
        plottedSeries.length === 1 &&
        s.metric !== "spending_cumulative" &&
        s.unit !== "kilograms" &&
        s.unit !== "bpm" &&
        s.unit !== "ms" &&
        s.unit !== "percent";

      eSeries.push(
        ...buildOverlayEntry(s, {
          yAxisIndex,
          useBar,
          data,
          tokens,
          trendline,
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
        ...chartTooltip(tokens),
        trigger: "axis",
        formatter: buildTooltipFormatter(
          tokens,
          (v, sid) => {
            const baseId = sid?.replace(/__(?:compare|trend)$/, "");
            const match = baseId ? seriesById.get(baseId) : undefined;
            return formatPlotValue(v, match?.unit ?? primaryUnit);
          },
          seriesById,
        ),
      },
      xAxis: { ...axis.xAxis, type: "category", data: labels },
      yAxis: yAxes.length === 1 ? yAxes[0] : yAxes,
      series: eSeries,
    };
  }, [
    averageLine,
    breakdownMode,
    data,
    donutCenterLabel,
    effectiveLayout,
    hasSignedDivergence,
    negativeKeySet,
    plottedSeries,
    primaryUnit,
    resolvedCompareTotal,
    seriesById,
    tokens,
    trendline,
    yAxisInterval,
  ]);

  const laneOptions = useMemo<EChartsCoreOption[]>(() => {
    if (effectiveLayout !== "lanes") return [];
    const base = orchardBaseOption(tokens);
    const labels = data.buckets.map((b) =>
      b.isPartial ? `${b.label} *` : b.label,
    );
    const axis = chartAxisBase(tokens);
    const nonEmptyIndices = plottedSeries
      .map((s, idx) => (hasAnyFiniteValue([s]) ? idx : -1))
      .filter((idx) => idx >= 0);
    const lastNonEmptyIdx = nonEmptyIndices.at(-1) ?? plottedSeries.length - 1;

    return plottedSeries.map((s, idx) => {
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
          ...chartTooltip(tokens),
          trigger: "axis",
          formatter: buildTooltipFormatter(
            tokens,
            (v) => formatPlotValue(v, s.unit),
            seriesById,
          ),
        },
        xAxis: {
          ...axis.xAxis,
          type: "category",
          data: labels,
          axisLabel: {
            ...axis.xAxis.axisLabel,
            show: isLast,
          },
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
        series: buildLaneSeries(s, data, tokens, trendline),
      };
    });
  }, [data, effectiveLayout, plottedSeries, seriesById, tokens, trendline]);

  const handleMainClick = (event: EChartClickEvent) => {
    if (!onSeriesClick) return;
    if (
      event.seriesId === "__prior_total__" ||
      event.seriesId === "__net_total__" ||
      event.seriesId?.endsWith("__compare") ||
      event.seriesId?.endsWith("__trend")
    ) {
      return;
    }
    if (effectiveLayout === "donut") {
      const sliceSeriesId =
        typeof event.data === "object" &&
        event.data !== null &&
        "seriesId" in event.data &&
        typeof (event.data as { seriesId?: unknown }).seriesId === "string"
          ? (event.data as { seriesId: string }).seriesId
          : null;
      const target = sliceSeriesId ? seriesById.get(sliceSeriesId) : undefined;
      if (target) onSeriesClick({ series: target, bucketIndex: null });
      return;
    }
    const target = event.seriesId ? seriesById.get(event.seriesId) : undefined;
    if (target) {
      onSeriesClick({
        series: target,
        bucketIndex:
          typeof event.dataIndex === "number" ? event.dataIndex : null,
      });
    }
  };

  const isEmpty =
    plottedSeries.length === 0 ||
    data.buckets.length === 0 ||
    !hasAnyFiniteValue(plottedSeries) ||
    (effectiveLayout === "donut" && positiveDonutCount === 0);

  if (isEmpty) {
    return (
      <ChartCard
        title={title}
        meta={subtitle}
        rows={[]}
        rowsLabel={title ?? "Chart data"}
        total={null}
        hideRowsToggle
        footer={footer}
      >
        <EmptyState size="inline" description={emptyDescription}>
          {emptyMessage}
        </EmptyState>
      </ChartCard>
    );
  }

  const granularityNoun =
    data.granularity === "day"
      ? "day"
      : data.granularity === "week"
        ? "week"
        : "month";

  const overflowMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-label="Chart options"
            className="px-1.5"
          />
        }
      >
        <MoreIcon aria-hidden="true" className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {effectiveLayout !== "donut" ? (
          <DropdownMenuItem onClick={() => setShowPivotTable((v) => !v)}>
            <TableIcon aria-hidden="true" className="size-3.5" />
            {showPivotTable
              ? effectiveLayout === "lanes"
                ? "Show lanes"
                : "Show chart"
              : `Table by ${granularityNoun}`}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onClick={() => downloadPlotCsv(data, csvFilename)}>
          <DownloadIcon aria-hidden="true" className="size-3.5" />
          Download CSV
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const supportsTrendline =
    (effectiveLayout === "lanes" || effectiveLayout === "overlay") &&
    data.buckets.length >= 3;
  const rollingLabel = rollingWindowForGranularity(
    data.granularity,
    data.buckets.length,
  ).label;
  const displayTrendlineToggle =
    supportsTrendline &&
    (showTrendlineToggle ??
      (effectiveLayout === "lanes" || Boolean(onTrendlineChange)));
  const trendlineControl = displayTrendlineToggle ? (
    <TrendlineToggle
      value={trendline}
      onChange={setTrendline}
      rollingLabel={rollingLabel}
    />
  ) : null;

  // Synced Timeline Lanes layout: one aligned ECharts lane per series, connected via `echarts.connect`.
  if (effectiveLayout === "lanes") {
    return (
      <PlotLanesView
        data={data}
        plottedSeries={plottedSeries}
        laneOptions={laneOptions}
        title={title}
        subtitle={subtitle}
        trendlineControl={trendlineControl}
        headerControls={headerControls}
        overflowMenu={overflowMenu}
        showPivotTable={showPivotTable}
        connectGroup={connectGroup}
        onSeriesClick={onSeriesClick}
      />
    );
  }

  const scatterR =
    effectiveLayout === "scatter" && plottedSeries.length >= 2
      ? pearsonCorrelation(plottedSeries[0]!.values, plottedSeries[1]!.values)
      : null;

  const partialBucket = data.buckets.find((b) => b.isPartial) ?? null;

  const controls = (
    <Row gap="xs" align="center" className="flex-nowrap">
      {effectiveLayout === "breakdown" ? (
        <Picker
          mode="segmented"
          compact
          label="Chart display mode"
          value={breakdownMode}
          onValueChange={(val) =>
            val && setBreakdownMode(val as BreakdownDisplayMode)
          }
          options={[
            {
              value: "amount",
              label: primaryUnit === "currency_cents" ? "$" : "#",
            },
            {
              value: "percent",
              label: hideRemainder
                ? `% of top ${plottedSeries.filter((s) => !s.isRemainder).length}`
                : "%",
            },
            {
              value: "trends",
              label: "Trends",
            },
          ]}
        />
      ) : null}
      {trendlineControl}
      {headerControls}
      {overflowMenu}
    </Row>
  );

  const legend = (
    <PlotLegend
      plottedSeries={plottedSeries}
      effectiveLayout={effectiveLayout}
      breakdownMode={breakdownMode}
      trendline={trendline}
      rollingLabel={rollingLabel}
      hasSignedDivergence={hasSignedDivergence}
      hasCompareTotal={Boolean(resolvedCompareTotal)}
      compareMode={data.compare}
      scatterR={scatterR}
      partialBucket={partialBucket}
      dateTo={data.dateTo}
      omittedDonutNegativeSum={omittedDonutNegativeSum}
      primaryUnit={primaryUnit}
      footnote={footnote}
      onSeriesClick={onSeriesClick}
      onReviewGap={onReviewGap}
    />
  );

  return (
    <ChartCard
      title={title}
      meta={subtitle}
      controls={controls}
      rows={summaryRows}
      rowsLabel={title ?? "Series summary"}
      formatValue={(val) => formatPlotValue(val, primaryUnit)}
      total={
        singleUnit && data.series[0]?.aggregation === "sum"
          ? data.series.reduce((sum, s) => sum + (s.total ?? 0), 0)
          : null
      }
      legend={showPivotTable ? undefined : legend}
      footer={footer}
    >
      {showPivotTable ? (
        <PlotPivotTable data={data} />
      ) : (
        <div
          className="h-[260px] sm:h-(--plot-height)"
          style={{ ["--plot-height" as string]: `${height}px` }}
        >
          <EChart
            option={mainOption}
            group={externalConnectGroup}
            ariaLabel={title ?? "Chart"}
            interactive={Boolean(onSeriesClick)}
            onClick={onSeriesClick ? handleMainClick : undefined}
          />
        </div>
      )}
    </ChartCard>
  );
}

function PlotLanesView({
  data,
  plottedSeries,
  laneOptions,
  title,
  subtitle,
  trendlineControl,
  headerControls,
  overflowMenu,
  showPivotTable,
  connectGroup,
  onSeriesClick,
}: {
  data: PlotQueryOutput;
  plottedSeries: readonly PlotSeriesOut[];
  laneOptions: readonly EChartsCoreOption[];
  title?: string;
  subtitle?: string;
  trendlineControl?: ReactNode;
  headerControls?: ReactNode;
  overflowMenu: ReactNode;
  showPivotTable: boolean;
  connectGroup: string;
  onSeriesClick?: PlotCanvasProps["onSeriesClick"];
}) {
  const nonEmptyIndices = plottedSeries
    .map((s, idx) => (hasAnyFiniteValue([s]) ? idx : -1))
    .filter((idx) => idx >= 0);
  const lastNonEmptyIdx = nonEmptyIndices.at(-1) ?? plottedSeries.length - 1;

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" className="flex-wrap gap-2">
        <div className="min-w-0 flex-1">
          {title ? (
            <h3 className="text-sm font-semibold tracking-[-0.01em] text-foreground-strong">
              {title}
            </h3>
          ) : null}
          {subtitle ? (
            <p className="text-xs text-muted-foreground">{subtitle}</p>
          ) : null}
        </div>
        <Row gap="xs" align="center" className="shrink-0">
          {trendlineControl}
          {headerControls}
          {overflowMenu}
        </Row>
      </Row>

      {showPivotTable ? (
        <PlotPivotTable data={data} />
      ) : (
        <Stack gap="xs">
          {plottedSeries.map((s, idx) => {
            const hasValues = hasAnyFiniteValue([s]);
            const MetricIcon = !s.breakdownKey
              ? PLOT_METRIC_ICONS[s.metric]
              : null;
            if (!hasValues) {
              return (
                <SunroomSheet key={s.id} className="px-4 py-2">
                  <Row justify="between" align="center" className="gap-2">
                    <Row gap="xs" align="center">
                      <ChartSwatch
                        color={s.colorToken}
                        pattern={s.pattern ?? undefined}
                      />
                      {MetricIcon ? (
                        <MetricIcon
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                      ) : null}
                      <span className="text-sm font-medium text-foreground-strong">
                        {s.label}
                      </span>
                    </Row>
                    <span className="text-xs text-muted-foreground">
                      No readings in this window
                    </span>
                  </Row>
                </SunroomSheet>
              );
            }

            const isLast = idx === lastNonEmptyIdx;
            const delta = formatPlotDelta(s.total, s.compareTotal, s.unit);
            const laneOption = laneOptions[idx]!;

            return (
              <SunroomSheet key={s.id} className="px-4 py-3">
                <Row justify="between" align="baseline" className="mb-1">
                  <Row gap="xs" align="center">
                    <ChartSwatch
                      color={s.colorToken}
                      pattern={s.pattern ?? undefined}
                    />
                    {MetricIcon ? (
                      <MetricIcon
                        className="size-3.5 shrink-0 text-muted-foreground"
                        aria-hidden
                      />
                    ) : null}
                    <span className="text-sm font-medium text-foreground-strong">
                      {s.label}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {s.aggregation === "avg" ? "avg" : s.aggregation}
                    </span>
                  </Row>
                  <Row gap="xs" align="baseline">
                    <span className="font-mono text-sm font-medium text-foreground-strong tabular-nums">
                      {formatPlotValue(s.total, s.unit)}
                    </span>
                    {delta ? (
                      <span className="font-mono text-xs text-muted-foreground tabular-nums">
                        {delta.text}
                        {delta.pctText ? ` (${delta.pctText})` : ""}
                      </span>
                    ) : null}
                  </Row>
                </Row>
                <div style={{ height: isLast ? 132 : 112 }}>
                  <EChart
                    option={laneOption}
                    group={connectGroup}
                    ariaLabel={`${s.label} timeline lane`}
                    onClick={
                      onSeriesClick
                        ? (e) => {
                            if (
                              e.seriesId?.endsWith("__compare") ||
                              e.seriesId?.endsWith("__trend")
                            ) {
                              return;
                            }
                            onSeriesClick({
                              series: s,
                              bucketIndex:
                                typeof e.dataIndex === "number"
                                  ? e.dataIndex
                                  : null,
                            });
                          }
                        : undefined
                    }
                  />
                </div>
              </SunroomSheet>
            );
          })}
        </Stack>
      )}
    </Stack>
  );
}

function PlotLegend({
  plottedSeries,
  effectiveLayout,
  breakdownMode,
  trendline,
  rollingLabel,
  hasSignedDivergence,
  hasCompareTotal,
  compareMode,
  scatterR,
  partialBucket,
  dateTo,
  omittedDonutNegativeSum,
  primaryUnit,
  footnote,
  onSeriesClick,
  onReviewGap,
}: {
  plottedSeries: readonly PlotSeriesOut[];
  effectiveLayout: Exclude<PlotLayoutMode, "auto">;
  breakdownMode: BreakdownDisplayMode;
  trendline: PlotTrendlineMode;
  rollingLabel: string;
  hasSignedDivergence: boolean;
  hasCompareTotal: boolean;
  compareMode: PlotQueryOutput["compare"];
  scatterR: number | null;
  partialBucket: PlotQueryOutput["buckets"][number] | null;
  dateTo: string;
  omittedDonutNegativeSum: number;
  primaryUnit: PlotSeriesOut["unit"];
  footnote?: ReactNode;
  onSeriesClick?: PlotCanvasProps["onSeriesClick"];
  onReviewGap?: PlotCanvasProps["onReviewGap"];
}) {
  return (
    <div className="space-y-1.5 pt-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
        {plottedSeries.map((s) => {
          const isGap =
            s.pattern === "hatch" && s.isRemainder && hasCurrentGapData(s);
          const isInteractive = Boolean(
            onSeriesClick && (!s.isRemainder || s.drillFilter !== null),
          );
          const content = (
            <>
              <ChartSwatch
                color={s.colorToken}
                pattern={s.pattern ?? undefined}
              />
              <span>{s.label}</span>
              <span className="font-mono text-foreground tabular-nums">
                {formatPlotValue(s.total, s.unit, true)}
              </span>
            </>
          );
          return (
            <span
              key={s.id}
              className="inline-flex items-center gap-1.5 text-left"
            >
              {isInteractive ? (
                <button
                  type="button"
                  onClick={() =>
                    onSeriesClick?.({ series: s, bucketIndex: null })
                  }
                  className="inline-flex cursor-pointer items-center gap-1.5 text-left hover:text-foreground-strong focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  {content}
                </button>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-left">
                  {content}
                </span>
              )}
              {isGap && onReviewGap ? (
                <button
                  type="button"
                  onClick={() => onReviewGap(s)}
                  className="text-2xs font-medium text-link hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  Review ›
                </button>
              ) : null}
            </span>
          );
        })}

        {effectiveLayout === "breakdown" &&
        breakdownMode === "amount" &&
        hasSignedDivergence ? (
          <span className="inline-flex items-center gap-1.5">
            <LineSwatch color="var(--foreground-strong)" />
            <span>Net total</span>
          </span>
        ) : null}

        {effectiveLayout === "breakdown" &&
        breakdownMode === "amount" &&
        hasCompareTotal ? (
          <span className="inline-flex items-center gap-1.5">
            <LineSwatch color="var(--muted-foreground)" dashed />
            <span>
              {compareMode === "prior_year"
                ? "Prior year total"
                : "Prior period total"}
            </span>
          </span>
        ) : null}

        {effectiveLayout === "overlay" && trendline !== "none" ? (
          <span className="inline-flex items-center gap-1.5">
            <LineSwatch
              color="var(--foreground-secondary)"
              dashed={trendline === "linear"}
            />
            <span>
              {trendline === "linear" ? "Linear trend" : rollingLabel}
            </span>
          </span>
        ) : null}

        {scatterR !== null ? (
          <span className="ml-auto font-mono text-xs text-foreground">
            Pearson r = {formatNumber(scatterR, 2)}
          </span>
        ) : null}
      </div>

      {partialBucket || omittedDonutNegativeSum < 0 || footnote ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-2xs text-muted-foreground">
          {partialBucket ? (
            <span>
              * {partialBucket.label} so far (through{" "}
              {formatCalendarDay(dateTo, "monthDay")})
            </span>
          ) : null}
          {omittedDonutNegativeSum < 0 ? (
            <span>
              Excludes{" "}
              {formatPlotValue(
                Math.abs(omittedDonutNegativeSum),
                primaryUnit,
                true,
              )}{" "}
              in credits
            </span>
          ) : null}
          {footnote ? <span>{footnote}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

/** Exact bucket-by-series data table (pivot twin of the visual chart). */
function PlotPivotTable({ data }: { data: PlotQueryOutput }) {
  return (
    <div className="max-h-[420px] overflow-auto rounded-well border border-hairline">
      <Table>
        <TableHeader className="sticky top-0 z-10 bg-card">
          <TableRow>
            <TableHead className="sticky top-0 left-0 z-20 bg-card">
              Bucket
            </TableHead>
            {data.series.map((s) => (
              <TableHead key={s.id} className="bg-card text-right">
                <span className="inline-flex items-center gap-1.5">
                  <ChartSwatch
                    color={s.colorToken}
                    pattern={s.pattern ?? undefined}
                  />
                  <span>{s.label}</span>
                </span>
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.buckets.map((bucket, bi) => (
            <TableRow key={bucket.key}>
              <TableCell className="sticky left-0 bg-card font-mono text-xs whitespace-nowrap">
                {bucket.label}
                {bucket.isPartial ? " *" : ""}
              </TableCell>
              {data.series.map((s) => (
                <TableCell
                  key={s.id}
                  className="text-right font-mono text-xs tabular-nums"
                >
                  {formatPlotValue(s.values[bi], s.unit)}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
