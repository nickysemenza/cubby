import type {
  PlotLayoutMode,
  PlotQueryOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";
import { cn } from "cn";
import { useId, useMemo, useState } from "react";

import {
  echartsDecal,
  escapeTooltipHtml,
  orchardAxisStyle,
  orchardTooltipOption,
  useChartTokens,
  type ChartTokens,
} from "~/lib/chart-theme";
import { formatCount } from "~/lib/number-format";
import {
  ChartCard,
  ChartSwatch,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import {
  EChart,
  type EChartClickEvent,
  type EChartsCoreOption,
} from "~/ui/data-ink/echarts";
import { Button } from "~/ui/primitives/button";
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
  formatVal: (v: number) => string,
) {
  return (raw: unknown) => {
    const items = (Array.isArray(raw) ? raw : [raw]) as Array<{
      axisValueLabel?: string;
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
        const swatchColor = escapeTooltipHtml(
          typeof item.color === "string" ? item.color : tokens.mutedForeground,
        );
        return `<div style="display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:2px">
          <span style="display:flex;align-items:center;gap:6px">
            <span style="width:8px;height:8px;border-radius:2px;background:${swatchColor};display:inline-block"></span>
            <span>${escapeTooltipHtml(item.seriesName ?? "")}</span>
          </span>
          <span style="font-family:${tokens.fontMono};font-weight:600">${escapeTooltipHtml(formatVal(v))}</span>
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
  /** Show the net total dashed line on breakdown stacked bars (e.g. spending). */
  showNetLine?: boolean;
  /** Called when a user clicks a bar/slice/point belonging to a series & bucket. */
  onSeriesClick?: (info: {
    series: PlotSeriesOut;
    bucketIndex: number | null;
  }) => void;
  /** Optional extra controls rendered in the chart header. */
  headerControls?: React.ReactNode;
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

export function PlotCanvas({
  data,
  layout,
  title,
  subtitle,
  height = 360,
  breakdownMode: controlledBreakdownMode,
  onBreakdownModeChange,
  showNetLine = false,
  onSeriesClick,
  headerControls,
  csvFilename,
}: PlotCanvasProps) {
  const tokens = useChartTokens();
  const [internalBreakdownMode, setInternalBreakdownMode] =
    useState<BreakdownDisplayMode>("amount");
  const [showPivotTable, setShowPivotTable] = useState(false);
  const connectGroup = useId();

  const breakdownMode = controlledBreakdownMode ?? internalBreakdownMode;
  const setBreakdownMode = onBreakdownModeChange ?? setInternalBreakdownMode;

  const effectiveLayout = resolveEffectiveLayout(layout, data.series);

  // Build ChartCard rows (totals per series) for universal Rows flip.
  const primaryUnit = data.series[0]?.unit ?? "count";
  const singleUnit = data.series.every((s) => s.unit === primaryUnit);

  const summaryRows = useMemo<ChartRowsDatum[]>(() => {
    return data.series.map((s) => ({
      key: s.id,
      label: s.emoji ? `${s.emoji} ${s.label}` : s.label,
      value: s.total ?? 0,
      color: s.colorToken,
      pattern: s.pattern ?? undefined,
      detail:
        s.count !== null
          ? `${s.count} ${s.unit === "hours" ? "nights" : "records"}`
          : undefined,
      onSelect: onSeriesClick
        ? () => onSeriesClick({ series: s, bucketIndex: null })
        : undefined,
    }));
  }, [data.series, onSeriesClick]);

  // Build ECharts option for non-lanes modes.
  const mainOption = useMemo<EChartsCoreOption>(() => {
    const labels = data.buckets.map((b) =>
      b.isPartial ? `${b.label} *` : b.label,
    );
    const axis = chartAxisBase(tokens);

    if (effectiveLayout === "donut") {
      const positive = data.series
        .filter((s) => (s.total ?? 0) > 0)
        .map((s) => {
          const color = tokens.resolveColor(s.colorToken);
          return {
            name: s.emoji ? `${s.emoji} ${s.label}` : s.label,
            value: s.total ?? 0,
            seriesId: s.id,
            itemStyle: {
              color,
              decal: s.pattern
                ? echartsDecal(s.pattern, color, tokens)
                : undefined,
            },
          };
        });
      const grandTotal = positive.reduce((sum, item) => sum + item.value, 0);
      return {
        animationDuration: 260,
        tooltip: {
          ...chartTooltip(tokens),
          trigger: "item",
          formatter: (params: {
            name?: string;
            value?: number;
            percent?: number;
          }) => {
            const val = formatPlotValue(params.value ?? 0, primaryUnit);
            return `<div style="font-weight:600;margin-bottom:2px">${escapeTooltipHtml(params.name ?? "")}</div><div>${escapeTooltipHtml(val)} (${formatNumber(params.percent ?? 0, 1)}%)</div>`;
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
            top: "44%",
            style: {
              text: formatPlotValue(grandTotal, primaryUnit, true),
              fill: tokens.foregroundStrong,
              font: `600 20px ${tokens.fontMono}`,
              textAlign: "center",
            },
          },
          {
            type: "text",
            left: "center",
            top: "54%",
            style: {
              text: "Positive total",
              fill: tokens.mutedForeground,
              font: `500 11px ${tokens.fontSans}`,
              textAlign: "center",
            },
          },
        ],
      };
    }

    if (effectiveLayout === "scatter" && data.series.length >= 2) {
      const sX = data.series[0]!;
      const sY = data.series[1]!;
      const points = data.buckets.flatMap((bucket, i) => {
        const x = sX.values[i];
        const y = sY.values[i];
        if (x === null || x === undefined || y === null || y === undefined) {
          return [];
        }
        return [{ value: [x, y], name: bucket.label, bucketIndex: i }];
      });
      return {
        animationDuration: 240,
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
          nameTextStyle: { color: tokens.mutedForeground, fontSize: 11 },
          axisLabel: {
            ...axis.xAxis.axisLabel,
            formatter: (v: number) => formatPlotAxisTick(v, sX.unit),
          },
        },
        yAxis: {
          ...axis.yAxis,
          type: "value",
          name: sY.label,
          nameTextStyle: { color: tokens.mutedForeground, fontSize: 11 },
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
      const eSeries = data.series.map((s) => {
        const base = s.values.find(
          (v): v is number => v !== null && v !== undefined && v !== 0,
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
          lineStyle: { color, width: 2.2 },
          itemStyle: { color },
          data: s.values.map((v) =>
            v === null || v === undefined || !base
              ? null
              : Math.round((v / Math.abs(base)) * 1000) / 10,
          ),
        };
      });
      return {
        animationDuration: 240,
        grid: chartGrid({ left: 54, right: 18, top: 18, bottom: 28 }),
        tooltip: {
          ...chartTooltip(tokens),
          trigger: "axis",
          formatter: buildTooltipFormatter(
            tokens,
            (v) => `${formatNumber(v, 1)} (idx)`,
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

      // Positive column denominators for 100% stacked mode.
      const positiveColSums = data.buckets.map((_, bi) =>
        data.series.reduce((sum, s) => sum + Math.max(0, s.values[bi] ?? 0), 0),
      );

      const eSeries: Array<Record<string, unknown>> = data.series.map((s) => {
        const color = tokens.resolveColor(s.colorToken);
        const name = s.emoji ? `${s.emoji} ${s.label}` : s.label;

        if (isTrends) {
          return {
            id: s.id,
            name,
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
            name,
            type: "bar",
            stack: "pct",
            barMaxWidth: 38,
            itemStyle: {
              color,
              decal: s.pattern
                ? echartsDecal(s.pattern, color, tokens)
                : undefined,
              borderRadius: [1, 1, 0, 0],
            },
            data: s.values.map((v, bi) => {
              const denom = positiveColSums[bi] ?? 0;
              if (denom <= 0 || v === null || v <= 0) return 0;
              return Math.round((v / denom) * 1000) / 10;
            }),
          };
        }

        // Signed stacking: positive values stack above 0, negative values stack below 0.
        return {
          id: s.id,
          name,
          type: "bar",
          stack: "total",
          barMaxWidth: 38,
          itemStyle: {
            color,
            decal: s.pattern
              ? echartsDecal(s.pattern, color, tokens)
              : undefined,
            borderRadius: [1, 1, 0, 0],
          },
          data: s.values.map((v, bi) => ({
            value: v,
            itemStyle: data.buckets[bi]?.isPartial
              ? { opacity: 0.72 }
              : undefined,
          })),
        };
      });

      // Add Net total line on signed amount mode when requested.
      if (showNetLine && !isPercent && !isTrends && data.series.length > 1) {
        const netValues = data.buckets.map((_, bi) =>
          data.series.reduce((sum, s) => sum + (s.values[bi] ?? 0), 0),
        );
        eSeries.push({
          name: "Net total",
          type: "line",
          smooth: 0.15,
          symbol: "circle",
          symbolSize: 5,
          z: 10,
          lineStyle: {
            color: tokens.foregroundStrong,
            width: 2,
            type: "dashed",
          },
          itemStyle: {
            color: tokens.foregroundStrong,
            borderColor: tokens.card,
            borderWidth: 1.5,
          },
          data: netValues,
        });
      }

      return {
        animationDuration: 240,
        grid: chartGrid({ left: 58, right: 18, top: 18, bottom: 28 }),
        tooltip: {
          ...chartTooltip(tokens),
          trigger: "axis",
          axisPointer: { type: isTrends ? "line" : "shadow" },
          formatter: buildTooltipFormatter(tokens, (v) =>
            isPercent
              ? `${formatNumber(v, 1)}%`
              : formatPlotValue(v, primaryUnit),
          ),
        },
        xAxis: { ...axis.xAxis, type: "category", data: labels },
        yAxis: {
          ...axis.yAxis,
          type: "value",
          minInterval: !isPercent && primaryUnit === "count" ? 1 : undefined,
          max: isPercent ? 100 : undefined,
          axisLabel: {
            ...axis.yAxis.axisLabel,
            formatter: (v: number) =>
              isPercent ? `${v}%` : formatPlotAxisTick(v, primaryUnit),
          },
        },
        series: eSeries,
      };
    }

    // Default: `overlay` (supports dual Y-axis when 2 different units are present + dashed compare overlay)
    const distinctUnits = [...new Set(data.series.map((s) => s.unit))];
    const yAxes = distinctUnits.slice(0, 2).map((unit, idx) => ({
      ...axis.yAxis,
      type: "value",
      minInterval: unit === "count" ? 1 : undefined,
      position: idx === 0 ? "left" : "right",
      splitLine: idx === 0 ? axis.yAxis.splitLine : { show: false },
      axisLabel: {
        ...axis.yAxis.axisLabel,
        formatter: (v: number) => formatPlotAxisTick(v, unit),
      },
    }));

    const eSeries: Array<Record<string, unknown>> = [];
    for (const s of data.series) {
      const color = tokens.resolveColor(s.colorToken);
      const yAxisIndex = Math.min(
        1,
        Math.max(0, distinctUnits.indexOf(s.unit)),
      );
      const useBar =
        data.series.length === 1 &&
        s.metric !== "spending_cumulative" &&
        s.unit !== "kilograms" &&
        s.unit !== "bpm" &&
        s.unit !== "ms" &&
        s.unit !== "percent";

      eSeries.push(
        useBar
          ? {
              id: s.id,
              name: s.label,
              type: "bar",
              yAxisIndex,
              barMaxWidth: 36,
              itemStyle: {
                color,
                borderRadius: [3, 3, 0, 0],
              },
              data: s.values.map((v, bi) => ({
                value: v,
                itemStyle: data.buckets[bi]?.isPartial
                  ? { opacity: 0.72 }
                  : undefined,
              })),
            }
          : {
              id: s.id,
              name: s.label,
              type: "line",
              yAxisIndex,
              smooth: 0.18,
              showSymbol: data.buckets.length <= 24,
              symbolSize: 5,
              connectNulls: false,
              lineStyle: { color, width: 2.2 },
              itemStyle: { color },
              areaStyle:
                s.metric === "spending_cumulative"
                  ? { color, opacity: 0.12 }
                  : undefined,
              data: s.values,
            },
      );

      if (s.compareValues) {
        eSeries.push({
          id: `${s.id}__compare`,
          name: `${s.label} (${data.compare === "prior_year" ? "prior yr" : "prior"})`,
          type: "line",
          yAxisIndex,
          smooth: 0.18,
          showSymbol: false,
          connectNulls: false,
          lineStyle: {
            color,
            width: 1.6,
            type: "dashed",
            opacity: 0.65,
          },
          itemStyle: { color, opacity: 0.65 },
          data: s.compareValues,
        });
      }
    }

    const seriesById = new Map(data.series.map((s) => [s.id, s]));

    return {
      animationDuration: 240,
      grid: chartGrid({
        left: 58,
        right: yAxes.length > 1 ? 58 : 18,
        top: 18,
        bottom: 28,
      }),
      tooltip: {
        ...chartTooltip(tokens),
        trigger: "axis",
        formatter: (raw: unknown) => {
          const items = (Array.isArray(raw) ? raw : [raw]) as Array<{
            axisValueLabel?: string;
            seriesId?: string;
            seriesName?: string;
            value?: number | { value?: number | null } | null;
            color?: string;
            seriesIndex?: number;
          }>;
          const header = escapeTooltipHtml(items[0]?.axisValueLabel ?? "");
          const lines = items
            .map((item) => {
              const v =
                typeof item.value === "object" && item.value !== null
                  ? item.value.value
                  : item.value;
              if (v === null || v === undefined || !Number.isFinite(v))
                return null;
              const baseId = item.seriesId?.replace(/__compare$/, "");
              const matchSeries = baseId ? seriesById.get(baseId) : undefined;
              const unit = matchSeries?.unit ?? primaryUnit;
              const swatchColor = escapeTooltipHtml(
                typeof item.color === "string"
                  ? item.color
                  : tokens.mutedForeground,
              );
              return `<div style="display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:2px">
                <span style="display:flex;align-items:center;gap:6px">
                  <span style="width:8px;height:8px;border-radius:2px;background:${swatchColor};display:inline-block"></span>
                  <span>${escapeTooltipHtml(item.seriesName ?? "")}</span>
                </span>
                <span style="font-family:${tokens.fontMono};font-weight:600">${escapeTooltipHtml(formatPlotValue(v, unit))}</span>
              </div>`;
            })
            .filter(Boolean)
            .join("");
          return `<div style="font-weight:600;margin-bottom:4px">${header}</div>${lines}`;
        },
      },
      xAxis: { ...axis.xAxis, type: "category", data: labels },
      yAxis: yAxes.length === 1 ? yAxes[0] : yAxes,
      series: eSeries,
    };
  }, [
    breakdownMode,
    data.buckets,
    data.compare,
    data.series,
    effectiveLayout,
    primaryUnit,
    showNetLine,
    tokens,
  ]);

  const laneOptions = useMemo<EChartsCoreOption[]>(() => {
    if (effectiveLayout !== "lanes") return [];
    const labels = data.buckets.map((b) =>
      b.isPartial ? `${b.label} *` : b.label,
    );
    const axis = chartAxisBase(tokens);
    return data.series.map((s, idx) => {
      const color = tokens.resolveColor(s.colorToken);
      const isLast = idx === data.series.length - 1;
      const useBar =
        s.unit === "currency_cents" ||
        s.unit === "count" ||
        s.unit === "steps" ||
        s.unit === "hours" ||
        s.unit === "minutes" ||
        s.unit === "usd";
      return {
        animationDuration: 220,
        grid: chartGrid({
          left: 56,
          right: 16,
          top: 10,
          bottom: isLast ? 24 : 8,
        }),
        tooltip: {
          ...chartTooltip(tokens),
          trigger: "axis",
          formatter: buildTooltipFormatter(tokens, (v) =>
            formatPlotValue(v, s.unit),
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
          minInterval: s.unit === "count" ? 1 : undefined,
          splitNumber: 3,
          axisLabel: {
            ...axis.yAxis.axisLabel,
            formatter: (v: number) => formatPlotAxisTick(v, s.unit),
          },
        },
        series: [
          useBar
            ? {
                id: s.id,
                name: s.label,
                type: "bar",
                barMaxWidth: 28,
                itemStyle: { color, borderRadius: [2, 2, 0, 0] },
                data: s.values,
              }
            : {
                id: s.id,
                name: s.label,
                type: "line",
                smooth: 0.18,
                showSymbol: false,
                connectNulls: false,
                lineStyle: { color, width: 2 },
                itemStyle: { color },
                areaStyle: { color, opacity: 0.1 },
                data: s.values,
              },
          ...(s.compareValues
            ? [
                {
                  id: `${s.id}__compare`,
                  name: `${s.label} (${data.compare === "prior_year" ? "prior yr" : "prior"})`,
                  type: "line",
                  smooth: 0.18,
                  showSymbol: false,
                  lineStyle: {
                    color,
                    width: 1.5,
                    type: "dashed",
                    opacity: 0.6,
                  },
                  data: s.compareValues,
                },
              ]
            : []),
        ],
      };
    });
  }, [data.buckets, data.compare, data.series, effectiveLayout, tokens]);

  const handleMainClick = (event: EChartClickEvent) => {
    if (!onSeriesClick) return;
    if (effectiveLayout === "donut") {
      const sliceSeriesId =
        typeof event.data === "object" &&
        event.data !== null &&
        "seriesId" in event.data &&
        typeof (event.data as { seriesId?: unknown }).seriesId === "string"
          ? (event.data as { seriesId: string }).seriesId
          : null;
      const target = sliceSeriesId
        ? data.series.find((s) => s.id === sliceSeriesId)
        : undefined;
      if (target) onSeriesClick({ series: target, bucketIndex: null });
      return;
    }
    const baseSeriesId = event.seriesId?.replace(/__compare$/, "");
    const target = baseSeriesId
      ? data.series.find((s) => s.id === baseSeriesId)
      : undefined;
    if (target) {
      onSeriesClick({
        series: target,
        bucketIndex:
          typeof event.dataIndex === "number" ? event.dataIndex : null,
      });
    }
  };

  if (data.series.length === 0 || data.buckets.length === 0) {
    return (
      <SunroomSheet className="p-6">
        <EmptyState
          size="inline"
          description="Try widening the date range or selecting a different metric."
        >
          No data in this window
        </EmptyState>
      </SunroomSheet>
    );
  }

  // Synced Timeline Lanes layout (Concept C): one aligned ECharts lane per series, connected via `echarts.connect`.
  if (effectiveLayout === "lanes") {
    return (
      <Stack gap="sm">
        <Row justify="between" align="center" className="flex-wrap gap-2">
          <div>
            {title ? (
              <h3 className="text-base font-semibold text-foreground-strong">
                {title}
              </h3>
            ) : null}
            {subtitle ? (
              <p className="text-xs text-muted-foreground">{subtitle}</p>
            ) : null}
          </div>
          <Row gap="xs" align="center">
            {headerControls}
            <Button
              size="sm"
              variant={showPivotTable ? "secondary" : "ghost"}
              onClick={() => setShowPivotTable((v) => !v)}
            >
              {showPivotTable ? "Lanes" : "Table"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => downloadPlotCsv(data, csvFilename)}
            >
              CSV
            </Button>
          </Row>
        </Row>

        {showPivotTable ? (
          <PlotPivotTable data={data} />
        ) : (
          <Stack gap="xs">
            {data.series.map((s, idx) => {
              const isLast = idx === data.series.length - 1;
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
                      <span className="text-sm font-medium text-foreground-strong">
                        {s.emoji ? `${s.emoji} ${s.label}` : s.label}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {s.aggregation === "avg" ? "avg" : s.aggregation}
                      </span>
                    </Row>
                    <Row gap="xs" align="baseline">
                      <span className="font-mono text-sm font-semibold text-foreground-strong tabular-nums">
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
                          ? (e) =>
                              onSeriesClick({
                                series: s,
                                bucketIndex:
                                  typeof e.dataIndex === "number"
                                    ? e.dataIndex
                                    : null,
                              })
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

  const scatterR =
    effectiveLayout === "scatter" && data.series.length >= 2
      ? pearsonCorrelation(data.series[0]!.values, data.series[1]!.values)
      : null;

  const controls = (
    <Row gap="xs" align="center" className="flex-wrap">
      {effectiveLayout === "breakdown" ? (
        <fieldset
          aria-label="Chart display mode"
          className="inline-flex rounded-well border border-hairline bg-well p-0.5 text-xs"
        >
          {(
            [
              {
                id: "amount",
                label: primaryUnit === "currency_cents" ? "$" : "#",
                ariaLabel:
                  primaryUnit === "currency_cents"
                    ? "Show dollar amounts"
                    : "Show raw values",
              },
              {
                id: "percent",
                label: "%",
                ariaLabel: "Show percent share",
              },
              {
                id: "trends",
                label: "Trends",
                ariaLabel: "Show trend lines",
              },
            ] as const
          ).map((mode) => (
            <button
              key={mode.id}
              type="button"
              onClick={() => setBreakdownMode(mode.id)}
              aria-pressed={breakdownMode === mode.id}
              aria-label={mode.ariaLabel}
              className={cn(
                "rounded-[5px] px-2 py-0.5 font-medium transition-colors",
                breakdownMode === mode.id
                  ? "bg-card text-foreground-strong shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {mode.label}
            </button>
          ))}
        </fieldset>
      ) : null}
      {headerControls}
      <Button
        size="sm"
        variant={showPivotTable ? "secondary" : "ghost"}
        onClick={() => setShowPivotTable((v) => !v)}
      >
        {showPivotTable ? "Chart" : "Buckets"}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => downloadPlotCsv(data, csvFilename)}
      >
        CSV
      </Button>
    </Row>
  );

  const legend = (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-2 text-xs text-muted-foreground">
      {data.series.map((s) => {
        const content = (
          <>
            <ChartSwatch
              color={s.colorToken}
              pattern={s.pattern ?? undefined}
            />
            <span>{s.emoji ? `${s.emoji} ${s.label}` : s.label}</span>
            <span className="font-mono text-foreground tabular-nums">
              {formatPlotValue(s.total, s.unit, true)}
            </span>
          </>
        );
        return onSeriesClick ? (
          <button
            key={s.id}
            type="button"
            onClick={() => onSeriesClick({ series: s, bucketIndex: null })}
            className="inline-flex cursor-pointer items-center gap-1.5 text-left hover:text-foreground-strong"
          >
            {content}
          </button>
        ) : (
          <span
            key={s.id}
            className="inline-flex items-center gap-1.5 text-left"
          >
            {content}
          </span>
        );
      })}
      {scatterR !== null ? (
        <span className="ml-auto font-mono text-xs text-foreground">
          Pearson r = {formatNumber(scatterR, 2)}
        </span>
      ) : null}
    </div>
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
    >
      {showPivotTable ? (
        <PlotPivotTable data={data} />
      ) : (
        <div style={{ height }}>
          <EChart
            option={mainOption}
            ariaLabel={title ?? "Chart"}
            onClick={onSeriesClick ? handleMainClick : undefined}
          />
        </div>
      )}
    </ChartCard>
  );
}

/** Exact bucket-by-series data table (pivot twin of the visual chart). */
function PlotPivotTable({ data }: { data: PlotQueryOutput }) {
  return (
    <div className="max-h-[420px] overflow-auto rounded-well border border-hairline">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="sticky left-0 bg-card">Bucket</TableHead>
            {data.series.map((s) => (
              <TableHead key={s.id} className="text-right">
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
