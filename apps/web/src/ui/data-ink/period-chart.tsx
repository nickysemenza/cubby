import { cn } from "cn";
import { useMemo, useState, type ReactNode } from "react";

import {
  orchardAxisStyle,
  orchardBaseOption,
  silentAxisTooltip,
  useChartTokens,
  type ChartTokens,
} from "~/lib/chart-theme";
import { formatCount } from "~/lib/number-format";

import { ChartCard, type ChartRowsDatum } from "./chart-card";
import { ChartRange } from "./chart-range";
import { EChart, type EChartProps, type EChartsCoreOption } from "./echarts";
import { LiveReadout } from "./live-readout";
import { SeriesCursorProvider, useSeriesCursor } from "./series-cursor";
import type { ValuePolarity } from "./spark-options";

/** One synchronized sub-panel inside a stacked multi-grid `PeriodChart`. */
export interface PeriodChartPanel {
  id: string;
  /** Short panel heading drawn directly above the panel's plot area. */
  label: string;
  /** Relative vertical height weight (default `1`). */
  height?: number;
  yAxis: Record<string, unknown>;
  series: Record<string, unknown>[];
}

/** Delta label helper shared across period telemetry charts. */
export function periodDelta(
  current: number | null | undefined,
  prior: number | null | undefined,
  label: string,
) {
  if (current == null || prior == null) return undefined;
  const delta = current - prior;
  return `${delta > 0 ? "+" : ""}${formatCount(delta)} ${label}`;
}

/** Default single-unit category/value axes for `PeriodChart`. */
export function periodAxes(
  tokens: ChartTokens,
  periods: readonly string[],
  label: (period: string) => string,
) {
  const axis = orchardAxisStyle(tokens);
  return {
    ...orchardBaseOption(tokens),
    grid: { top: 12, right: 12, bottom: 26, left: 48 },
    xAxis: {
      ...axis,
      type: "category",
      data: periods,
      splitLine: { show: false },
      axisLabel: { ...axis.axisLabel, hideOverlap: true, formatter: label },
    },
    yAxis: { ...axis, type: "value", min: 0, splitNumber: 3 },
  };
}

/**
 * Hatched `markArea` covering unretained periods `[0, firstObservedIndex - 1]`
 * with a dashed boundary line and an 11px mono label. Spread onto one series
 * per grid.
 */
function unretainedHorizonMarkArea({
  periods,
  beforeIndex,
  label = "Before retention",
  tokens,
}: {
  periods: readonly string[];
  beforeIndex: number;
  label?: string;
  tokens: ChartTokens;
}) {
  if (beforeIndex <= 0 || beforeIndex >= periods.length) return {};
  const first = periods[0];
  const boundary = periods[beforeIndex];
  if (first === undefined || boundary === undefined) return {};
  const muted = tokens.mutedForeground;
  return {
    markArea: {
      silent: true,
      itemStyle: {
        color: muted,
        opacity: 0.14,
        decal: {
          symbol: "rect",
          dashArrayX: [1, 0],
          dashArrayY: [2, 5],
          rotation: Math.PI / 4,
          color: muted,
        },
      },
      emphasis: { disabled: true },
      data: [[{ xAxis: first }, { xAxis: boundary }]],
    },
    markLine: {
      silent: true,
      symbol: "none",
      lineStyle: { color: muted, width: 1, type: [2, 2] as [number, number] },
      label: {
        show: true,
        position: "insideEndTop" as const,
        formatter: label,
        color: muted,
        fontFamily: tokens.fontMono,
        fontSize: 11,
      },
      emphasis: { disabled: true },
      data: [{ xAxis: boundary }],
    },
  };
}

/**
 * Build an ECharts option with stacked synchronized `gridIndex` sub-panels
 * sharing one X-axis domain and crosshair — keeping incompatible units off
 * overlaid dual Y-axes.
 */
export function stackedPeriodOption({
  tokens,
  periods,
  formatAxisLabel,
  panels,
  left = 56,
  right = 14,
  boundaryGap = true,
  unretainedBeforeIndex,
  unretainedLabel,
}: {
  tokens: ChartTokens;
  periods: readonly string[];
  formatAxisLabel: (period: string) => string;
  panels: readonly PeriodChartPanel[];
  left?: number;
  right?: number;
  boundaryGap?: boolean;
  unretainedBeforeIndex?: number | null;
  unretainedLabel?: string;
}): EChartsCoreOption {
  const axis = orchardAxisStyle(tokens);
  const headerPct = 8;
  const footerPct = 11;
  const gapPct = panels.length > 1 ? 5 : 0;
  const available =
    100 -
    footerPct -
    headerPct * panels.length -
    gapPct * Math.max(0, panels.length - 1);
  const totalWeight = panels.reduce(
    (sum, panel) => sum + (panel.height ?? 1),
    0,
  );
  const grid: Record<string, unknown>[] = [];
  const xAxis: Record<string, unknown>[] = [];
  const yAxis: Record<string, unknown>[] = [];
  const title: Record<string, unknown>[] = [];
  const series: Record<string, unknown>[] = [];

  let cursorPct = 0;
  const hasHorizon =
    unretainedBeforeIndex != null &&
    unretainedBeforeIndex > 0 &&
    unretainedBeforeIndex < periods.length;

  panels.forEach((panel, index) => {
    const isLast = index === panels.length - 1;
    const heightPct =
      totalWeight > 0 ? ((panel.height ?? 1) / totalWeight) * available : 0;
    title.push({
      text: panel.label,
      left: left - 2,
      top: `${cursorPct}%`,
      textStyle: {
        color: tokens.mutedForeground,
        fontFamily: tokens.fontSans,
        fontSize: 11,
        fontWeight: 500,
      },
    });
    grid.push({
      left,
      right,
      top: `${cursorPct + headerPct}%`,
      height: `${heightPct}%`,
      containLabel: false,
    });
    xAxis.push({
      ...axis,
      gridIndex: index,
      type: "category",
      boundaryGap,
      data: periods,
      splitLine: { show: false },
      axisTick: { show: isLast },
      axisLine: {
        ...axis.axisLine,
        show: true,
      },
      axisLabel: isLast
        ? {
            ...axis.axisLabel,
            hideOverlap: true,
            formatter: formatAxisLabel,
          }
        : { show: false },
    });
    yAxis.push({
      ...axis,
      gridIndex: index,
      type: "value",
      splitNumber: 2,
      ...panel.yAxis,
    });
    const horizon =
      hasHorizon && index === 0
        ? unretainedHorizonMarkArea({
            periods,
            beforeIndex: unretainedBeforeIndex,
            label: unretainedLabel,
            tokens,
          })
        : hasHorizon
          ? unretainedHorizonMarkArea({
              periods,
              beforeIndex: unretainedBeforeIndex,
              label: "",
              tokens,
            })
          : {};
    panel.series.forEach((item, seriesIndex) => {
      series.push({
        ...item,
        xAxisIndex: index,
        yAxisIndex: index,
        ...(seriesIndex === 0 && hasHorizon ? horizon : {}),
      });
    });
    cursorPct += headerPct + heightPct + gapPct;
  });

  return {
    ...orchardBaseOption(tokens),
    axisPointer: {
      link: [{ xAxisIndex: "all" }],
    },
    title,
    grid,
    xAxis,
    yAxis,
    series,
  };
}

export interface PeriodChartProps {
  /** Single-grid ECharts option. Ignored when `panels` is provided. */
  option?: EChartProps["option"];
  /** Stacked synchronized sub-panels sharing one X-axis/cursor (no dual Y-axes). */
  panels?: readonly PeriodChartPanel[];
  formatAxisLabel?: (period: string) => string;
  panelLeft?: number;
  panelRight?: number;
  panelBoundaryGap?: boolean;
  /** Index of the first retained observation; hatches `[0, index)` behind series. */
  unretainedBeforeIndex?: number | null;
  unretainedLabel?: string;
  ariaLabel: string;
  periods: readonly string[];
  describe: (index: number, period: string) => string;
  formatPeriod?: (period: string) => string;
  source?: (period: string, series?: string) => ReactNode;
  initial?: string;
  /** Optional `ChartCard` framing props — when `title` or `rows` is supplied,
   * `PeriodChart` renders inside `ChartCard` with a live readout and Rows view. */
  title?: ReactNode;
  subtitle?: ReactNode;
  eyebrow?: ReactNode;
  hero?: ReactNode;
  /** Idle readout string/node. Enables `LiveReadout` tracking the cursor. */
  summary?: ReactNode;
  readoutSize?: "compact" | "hero";
  delta?: (index: number, period: string) => string | undefined;
  partialIndexes?: readonly number[];
  controls?: ReactNode;
  rows?: readonly ChartRowsDatum[];
  rowsLabel?: string;
  formatValue?: (value: number) => string;
  total?: number | null;
  totalLabel?: string;
  polarity?: ValuePolarity;
  legend?: ReactNode;
  caption?: ReactNode;
  /** Join an existing ancestor `SeriesCursorProvider` instead of creating one. */
  sharedCursor?: boolean;
  /** Height class for the chart canvas area inside `ChartCard` (default `"h-52"`). */
  chartClassName?: string;
  className?: string;
}

function PeriodReadout({
  title,
  periods,
  summary,
  describe,
  formatPeriod,
  partialIndexes,
  delta,
  size = "compact",
}: {
  title: ReactNode;
  periods: readonly string[];
  summary: ReactNode;
  describe: (index: number, period: string) => string;
  formatPeriod?: (period: string) => string;
  partialIndexes?: readonly number[];
  delta?: (index: number, period: string) => string | undefined;
  size?: "compact" | "hero";
}) {
  const { cursor, clear } = useSeriesCursor((period) =>
    periods.includes(period),
  );
  const index = cursor ? periods.indexOf(cursor.period) : -1;
  const activePeriod = index >= 0 ? periods[index]! : undefined;
  return (
    <LiveReadout
      title={typeof title === "string" ? title : undefined}
      size={size}
      state={index < 0 ? "idle" : cursor?.locked ? "locked" : "scrub"}
      status={
        size === "hero" && activePeriod
          ? `${cursor?.locked ? "Locked" : "Scrub"} · ${formatPeriod ? formatPeriod(activePeriod) : activePeriod}`
          : undefined
      }
      onUnlock={size === "hero" ? clear : undefined}
      value={activePeriod ? describe(index, activePeriod) : summary}
      delta={activePeriod ? delta?.(index, activePeriod) : undefined}
      context={
        activePeriod
          ? (formatPeriod ? formatPeriod(activePeriod) : activePeriod) +
            (partialIndexes?.includes(index) ? " · partial" : "")
          : undefined
      }
    />
  );
}

function PeriodChartBody({
  option,
  panels,
  formatAxisLabel,
  panelLeft,
  panelRight,
  panelBoundaryGap,
  unretainedBeforeIndex,
  unretainedLabel,
  ariaLabel,
  periods,
  describe,
  formatPeriod = (period) => period,
  source,
  initial,
  partialIndexes,
}: Pick<
  PeriodChartProps,
  | "option"
  | "panels"
  | "formatAxisLabel"
  | "panelLeft"
  | "panelRight"
  | "panelBoundaryGap"
  | "unretainedBeforeIndex"
  | "unretainedLabel"
  | "ariaLabel"
  | "periods"
  | "describe"
  | "formatPeriod"
  | "source"
  | "initial"
  | "partialIndexes"
>) {
  const tokens = useChartTokens();
  const baseOption = useMemo<EChartsCoreOption>(() => {
    if (panels && panels.length > 0) {
      return stackedPeriodOption({
        tokens,
        periods,
        formatAxisLabel: formatAxisLabel ?? formatPeriod,
        panels,
        left: panelLeft,
        right: panelRight,
        boundaryGap: panelBoundaryGap,
        unretainedBeforeIndex,
        unretainedLabel,
      });
    }
    return option ?? {};
  }, [
    panels,
    option,
    tokens,
    periods,
    formatAxisLabel,
    formatPeriod,
    panelLeft,
    panelRight,
    panelBoundaryGap,
    unretainedBeforeIndex,
    unretainedLabel,
  ]);
  const periodOption = useMemo(
    () => ({ ...baseOption, tooltip: silentAxisTooltip(tokens) }),
    [baseOption, tokens],
  );
  const selection = useSeriesCursor((period) => periods.includes(period));
  const [mark, setMark] = useState<{ period: string; series?: string }>();
  const selected = selection.cursor
    ? periods.indexOf(selection.cursor.period)
    : -1;
  const index =
    selected >= 0
      ? selected
      : Math.max(0, initial ? periods.indexOf(initial) : periods.length - 1);
  const period = periods[index];
  if (period === undefined) return null;
  const locked = selection.cursor?.locked && selected >= 0;
  const described =
    describe(index, period) +
    (partialIndexes?.includes(index) ? " · partial" : "");
  const text = formatPeriod(period) + " · " + described;
  const toggle = (key: string) =>
    locked && period === key ? selection.clear() : selection.lock(key);
  return (
    <div className="flex h-full min-w-0 flex-col gap-1">
      <div
        className="min-h-0 flex-1"
        onPointerLeave={selection.leave}
        onPointerCancel={selection.leave}
      >
        <EChart
          option={periodOption}
          cursorLocked={locked}
          activeBucketIndex={selected < 0 ? null : selected}
          onBucketLeave={selection.leave}
          ariaLabel={ariaLabel}
          interactive
          onBucketFocus={(i) => {
            const key = periods[i];
            if (key) selection.preview(key);
          }}
          onClick={(event) => {
            const key = periods[event.dataIndex];
            if (key) {
              setMark({ period: key, series: event.seriesId });
              toggle(key);
            }
          }}
        />
      </div>
      <div className="relative flex flex-wrap items-center gap-x-2 text-xs tabular-nums">
        <ChartRange
          min={0}
          max={periods.length - 1}
          value={index}
          aria-label={ariaLabel + " period"}
          aria-valuetext={locked ? `${text}, locked` : text}
          className="min-h-6 w-20 shrink-0 cursor-pointer accent-current pointer-coarse:min-h-11"
          onChange={(event) => {
            const key = periods[event.currentTarget.valueAsNumber];
            if (key) {
              setMark(undefined);
              selection.lock(key);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              toggle(period);
            }
            if (event.key === "Escape" && selection.cursor) {
              event.stopPropagation();
              selection.clear();
            }
          }}
        />
        <span className="min-w-0 flex-1 basis-36">{text}</span>
        {locked &&
          source?.(period, mark?.period === period ? mark.series : undefined)}
        <button
          type="button"
          className="min-h-6 text-link hover:underline pointer-coarse:min-h-11"
          onClick={() => {
            setMark(undefined);
            toggle(period);
          }}
        >
          {locked ? "Unlock" : "Lock"}
        </button>
      </div>
    </div>
  );
}

/**
 * One calendar axis. A missing bucket keeps its date and never borrows its
 * neighbour's value. When `title` or `rows` is passed, renders inside
 * `ChartCard` with an optional `LiveReadout` header, `Rows` tabular toggle,
 * unretained-horizon hatching, and synchronized stacked `gridIndex` panels.
 */
export function PeriodChart(props: PeriodChartProps) {
  const {
    title,
    subtitle,
    eyebrow,
    hero,
    summary,
    readoutSize,
    delta,
    partialIndexes,
    controls,
    rows,
    rowsLabel,
    formatValue,
    total,
    totalLabel,
    polarity,
    legend,
    caption,
    sharedCursor,
    chartClassName = "h-52",
    className,
    periods,
    describe,
    formatPeriod,
    ariaLabel,
  } = props;
  const framed = title != null || rows != null || summary != null;
  if (!framed) {
    return <PeriodChartBody {...props} />;
  }
  const hasReadout = summary != null;
  const chart = (
    <div className={cn("min-w-0", chartClassName)}>
      <PeriodChartBody {...props} />
    </div>
  );
  const card = (
    <ChartCard
      eyebrow={eyebrow}
      hero={hero}
      title={hasReadout ? undefined : title}
      readout={
        hasReadout ? (
          <PeriodReadout
            title={title ?? ariaLabel}
            periods={periods}
            summary={summary}
            describe={describe}
            formatPeriod={formatPeriod}
            partialIndexes={partialIndexes}
            delta={delta}
            size={readoutSize}
          />
        ) : undefined
      }
      meta={subtitle}
      controls={controls}
      rows={rows ?? []}
      rowsLabel={rowsLabel ?? ariaLabel}
      formatValue={formatValue}
      total={total}
      totalLabel={totalLabel}
      polarity={polarity}
      legend={legend}
      hideRowsToggle={!rows}
      footer={
        caption ? (
          <p className="text-xs text-muted-foreground">{caption}</p>
        ) : null
      }
      className={className}
    >
      {chart}
    </ChartCard>
  );
  return sharedCursor ? (
    card
  ) : (
    <SeriesCursorProvider periods={periods}>{card}</SeriesCursorProvider>
  );
}
