import type {
  PlotBucket,
  PlotLayoutMode,
  PlotQueryOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";
import { type ReactNode, useMemo, useState } from "react";

import { useChartTokens } from "~/lib/chart-theme";
import { ChartCard, ChartSwatch } from "~/ui/data-ink/chart-card";
import {
  EChart,
  type EChartClickEvent,
  type EChartsCoreOption,
} from "~/ui/data-ink/echarts";
import { LiveReadout, type ReadoutTone } from "~/ui/data-ink/live-readout";
import { ScrubRange } from "~/ui/data-ink/scrub-range";
import {
  SeriesCursorProvider,
  cursorIndex,
  useSeriesCursor,
  type SeriesCursor,
} from "~/ui/data-ink/series-cursor";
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
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  downloadPlotCsv,
  formatPlotDelta,
  formatPlotValue,
} from "./plot-format";
import { PLOT_METRIC_ICONS } from "./plot-icons";
import {
  canUseShareLayout,
  hasAnyFiniteValue,
  isAuxSeriesId,
  pearsonCorrelation,
  resolveBreakdownTotals,
  resolveCardTotal,
  resolveEffectiveLayout,
  resolvePlotClick,
  rollupForPlotted,
  shareLayoutUnavailableReason,
  splitRollupSeries,
  summarizeDonut,
  type EffectivePlotLayout,
} from "./plot-layout";
import {
  PlotLegend,
  PlotPivotTable,
  buildPlotSummaryRows,
  seriesDisplayLabel,
} from "./plot-legend";
import {
  buildPlotLaneOptions,
  buildPlotMainOption,
  importHorizonIndex,
  lastNonEmptyLaneIndex,
  resolveSeriesStyles,
  shortPlainDate,
  type BreakdownDisplayMode,
  type PlotBandPair,
  type PlotSeriesStyle,
} from "./plot-options";
import {
  priorBucketValue,
  resolvePlotReadout,
  type PlotReadoutSource,
} from "./plot-readout";
import {
  rollingWindowForGranularity,
  type PlotTrendlineMode,
} from "./plot-trendline";

export type { BreakdownDisplayMode } from "./plot-options";

/** What a click on a bar, slice, point, lane, or legend row selects. */
export interface PlotInspectTarget {
  series: PlotSeriesOut;
  /** The clicked bucket, or null for a whole-window selection (slice, legend row). */
  bucketIndex: number | null;
  bucket: PlotBucket | null;
  /** The value at that bucket, or the series total. */
  value: number | null;
  /** Every bucket in the response, for hosts that step or clamp. */
  buckets: readonly PlotBucket[];
}

/** Which direction of change the readout colours as good news. */
type PlotDeltaPolarity = "up-good" | "up-bad";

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
  /** Default uncontrolled trendline mode when `trendline` is omitted. */
  defaultTrendline?: PlotTrendlineMode;
  onTrendlineChange?: (mode: PlotTrendlineMode) => void;
  /** Show the compact trendline toggle (defaults to true on `lanes` and when controlled). */
  showTrendlineToggle?: boolean;
  /** Draw the solid net total on breakdown stacks when credits separate net from gross. */
  showNetLine?: boolean;
  /** Hide `role: "other"` remainders from breakdown charts so top-N series can breathe. */
  hideRemainder?: boolean;
  /** Breakdown keys plotted below the zero line (e.g. `["awake"]` on Sleep). */
  negativeKeys?: readonly string[];
  /** Optional horizontal average reference line. */
  averageLine?: { value: number; label: string } | null;
  /** Optional explicit Y-axis tick interval (e.g. `2` for 2-hour sleep ticks). */
  yAxisInterval?: number;
  /** Center subtitle inside donut rings. */
  donutCenterLabel?: string;
  emptyMessage?: string;
  emptyDescription?: string;
  /** Optional footnote rendered quietly below the legend. */
  footnote?: ReactNode;
  /**
   * At 780px of viewport width and up, a 200px panel beside the chart lists every
   * series at the cursor's bucket (the window totals while idle). Spending only.
   */
  sideBreakdown?: boolean;
  /** Last imported day: later buckets draw a hatched import horizon. */
  importHorizonDate?: string | null;
  /** Overlay envelopes such as p50–p90 (the high series becomes the band edge). */
  bandPairs?: readonly PlotBandPair[];
  /** Colour the readout's deltas; omitted, deltas stay neutral. */
  deltaPolarity?: PlotDeltaPolarity;
  /** Explore only: drag across the x axis to pick an inclusive bucket range. */
  onBrushRange?: (start: PlotBucket, end: PlotBucket) => void;
  /** A series carrying a `drill` target was selected (bar, slice, lane, legend row). */
  onInspect?: (target: PlotInspectTarget) => void;
  /** Any series was selected, with or without a drill target. */
  onSeriesClick?: (target: PlotInspectTarget) => void;
  /** A bucket (x-axis period) was selected on a time-axis chart. */
  onBucketClick?: (bucketIndex: number, bucket: PlotBucket) => void;
  /** Optional extra controls rendered in the chart header. */
  headerControls?: ReactNode;
  /** Optional footer slot inside ChartCard (e.g. Disclosure). */
  footer?: ReactNode;
  csvFilename?: string;
}

function PlotEmptyCard({
  title,
  subtitle,
  footer,
  message,
  description,
}: {
  title?: string;
  subtitle?: string;
  footer?: ReactNode;
  message: string;
  description: string;
}) {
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
      <EmptyState size="inline" description={description}>
        {message}
      </EmptyState>
    </ChartCard>
  );
}

function isPlotEmpty(
  data: PlotQueryOutput,
  plotted: readonly PlotSeriesOut[],
  layout: EffectivePlotLayout,
  positiveDonutCount: number,
): boolean {
  return (
    plotted.length === 0 ||
    data.buckets.length === 0 ||
    !hasAnyFiniteValue(plotted) ||
    (layout === "donut" && positiveDonutCount === 0)
  );
}

function tableToggleLabel(
  showingTable: boolean,
  layout: EffectivePlotLayout,
  granularity: PlotQueryOutput["granularity"],
): string {
  if (!showingTable) return `Table by ${granularity}`;
  return layout === "lanes" ? "Show lanes" : "Show chart";
}

/** Trendlines suit time lines with 3+ buckets; lanes show the toggle by default. */
function showsTrendlineToggle(opts: {
  layout: EffectivePlotLayout;
  bucketCount: number;
  explicit: boolean | undefined;
  controlled: boolean;
}): boolean {
  const supported =
    (opts.layout === "lanes" || opts.layout === "overlay") &&
    opts.bucketCount >= 3;
  return (
    supported && (opts.explicit ?? (opts.layout === "lanes" || opts.controlled))
  );
}

function amountModeLabel(unit: PlotSeriesOut["unit"]): string {
  return unit === "currency_cents" || unit === "usd" ? "$" : "#";
}

function PlotOverflowMenu({
  canShowTable,
  tableLabel,
  onToggleTable,
  onDownload,
}: {
  canShowTable: boolean;
  tableLabel: string;
  onToggleTable: () => void;
  onDownload: () => void;
}) {
  return (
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
        {canShowTable ? (
          <DropdownMenuItem onClick={onToggleTable}>
            <TableIcon aria-hidden="true" className="size-3.5" />
            {tableLabel}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onClick={onDownload}>
          <DownloadIcon aria-hidden="true" className="size-3.5" />
          Download CSV
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** `$ · % · Trends` for breakdown stacks; `%` stays visible but disabled on non-additive data. */
function BreakdownModePicker({
  value,
  onChange,
  amountLabel,
  percentLabel,
  shareReason,
}: {
  value: BreakdownDisplayMode;
  onChange: (mode: BreakdownDisplayMode) => void;
  amountLabel: string;
  percentLabel: string;
  shareReason: string | null;
}) {
  return (
    <Picker
      mode="segmented"
      compact
      label="Chart display mode"
      value={value}
      onValueChange={(val) => val && onChange(val as BreakdownDisplayMode)}
      options={[
        { value: "amount", label: amountLabel },
        {
          value: "percent",
          label: percentLabel,
          description: shareReason ?? "Share of each period",
          disabledReason: shareReason ?? undefined,
        },
        { value: "trends", label: "Trends" },
      ]}
    />
  );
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

const LAYOUT_NOUN: Record<EffectivePlotLayout, string> = {
  overlay: "overlay",
  lanes: "synced lanes",
  normalized: "indexed lines",
  breakdown: "stacked bars",
  donut: "donut",
  scatter: "scatter",
};

/** Why the drawn layout differs from the requested one, in the member's words. */
function layoutSwapNote(
  requested: PlotLayoutMode,
  effective: EffectivePlotLayout,
  plotted: readonly PlotSeriesOut[],
): string | null {
  if (requested === "auto" || requested === effective) return null;
  if (requested === "donut") {
    const reason = shareLayoutUnavailableReason(plotted);
    return `Donut unavailable: ${reason ?? "nothing to divide"}. Showing ${LAYOUT_NOUN[effective]}.`;
  }
  if (requested === "breakdown" && effective === "overlay") {
    return "These values do not add up, so they are drawn side by side instead of stacked.";
  }
  return `Showing ${LAYOUT_NOUN[effective]}: the selected measures use different units or requests.`;
}

/**
 * Join the nearest `SeriesCursorProvider` (a page syncing several cards) or
 * own one for this card's buckets.
 */
function PlotCursorScope({
  periods,
  children,
}: {
  periods: readonly string[];
  children: ReactNode;
}) {
  const { shared } = useSeriesCursor(() => true);
  return shared ? (
    children
  ) : (
    <SeriesCursorProvider periods={periods}>{children}</SeriesCursorProvider>
  );
}

/**
 * The shared analytics chart: picks a safe layout from series roles and
 * additivity, draws it with Orchard tokens, states the window or the cursor's
 * bucket in a live header, and reports selections through `onInspect` /
 * `onSeriesClick` / `onBucketClick`.
 */
export function PlotCanvas(props: PlotCanvasProps) {
  const periods = useMemo(
    () => props.data.buckets.map((b) => b.key),
    [props.data.buckets],
  );
  return (
    <PlotCursorScope periods={periods}>
      <PlotCanvasBody {...props} periods={periods} />
    </PlotCursorScope>
  );
}

const DELTA_TONE: Record<
  PlotDeltaPolarity,
  Record<"up" | "down" | "flat", ReadoutTone>
> = {
  "up-good": { up: "positive", down: "destructive", flat: "muted" },
  "up-bad": { up: "destructive", down: "positive", flat: "muted" },
};

function deltaTone(
  direction: "up" | "down" | "flat" | undefined,
  polarity: PlotDeltaPolarity | undefined,
): ReadoutTone {
  return direction && polarity ? DELTA_TONE[polarity][direction] : "muted";
}

function compareNoun(data: PlotQueryOutput): string {
  return data.compare === "prior_year" ? "prior year" : "prior period";
}

/** "Dec partial · hatched past Dec 15": what the idle window figure includes. */
function windowContext(
  data: PlotQueryOutput,
  importHorizonDate: string | null | undefined,
): string | undefined {
  const parts: string[] = [];
  const partial = data.buckets.find((b) => b.isPartial);
  if (partial) parts.push(`${partial.label} partial`);
  if (importHorizonIndex(data, importHorizonDate) !== null && importHorizonDate)
    parts.push(`hatched past ${shortPlainDate(importHorizonDate)}`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function bucketStatus(bucket: PlotBucket, locked: boolean): string {
  return (
    (locked ? "Locked · " : "Scrub · ") +
    bucket.label +
    (bucket.isPartial ? " · partial" : "")
  );
}

/**
 * The Robinhood header: the window figure (and its change against the
 * compare range) while idle; the cursor bucket's figure and its change from
 * the bucket before while scrubbing or locked, with a drill link when locked.
 */
function PlotReadout({
  data,
  source,
  index,
  locked,
  multiple,
  importHorizonDate,
  polarity,
  onUnlock,
  onDrill,
}: {
  data: PlotQueryOutput;
  source: PlotReadoutSource;
  index: number;
  locked: boolean;
  /** Several measures drawn: name the one the figure reads. */
  multiple: boolean;
  importHorizonDate?: string | null;
  polarity?: PlotDeltaPolarity;
  onUnlock: () => void;
  onDrill?: (index: number) => void;
}) {
  const bucket = index >= 0 ? data.buckets[index] : undefined;
  const named =
    multiple && source.series ? seriesDisplayLabel(source.series) + " " : "";
  if (!bucket) {
    const delta = formatPlotDelta(
      source.total,
      source.compareTotal,
      source.unit,
    );
    return (
      <LiveReadout
        state="idle"
        status={
          source.kind === "series" && source.series?.aggregation !== "sum"
            ? `Window ${source.series?.aggregation ?? ""}`.trim()
            : "Window total"
        }
        value={named + formatPlotValue(source.total, source.unit)}
        delta={
          delta
            ? `${delta.pctText ?? delta.text} vs ${compareNoun(data)}`
            : undefined
        }
        deltaTone={deltaTone(delta?.direction, polarity)}
        context={windowContext(data, importHorizonDate)}
      />
    );
  }
  const value = source.values[index] ?? null;
  const prior = priorBucketValue(source.values, index);
  const delta = prior ? formatPlotDelta(value, prior.value, source.unit) : null;
  const drill =
    locked && onDrill && source.series?.drill && value != null ? (
      <Button
        type="button"
        size="xs"
        variant="ghost"
        className="px-2 font-sans text-link"
        onClick={() => onDrill(index)}
      >
        Show {source.series.countNoun[1]} →
      </Button>
    ) : null;
  return (
    <LiveReadout
      state={locked ? "locked" : "scrub"}
      status={bucketStatus(bucket, locked)}
      value={
        named +
        (value == null ? "No data" : formatPlotValue(value, source.unit))
      }
      delta={
        delta
          ? `${delta.text} vs ${data.buckets[prior!.index]?.label ?? "prior"}`
          : undefined
      }
      deltaTone={deltaTone(delta?.direction, polarity)}
      context={bucket.isPartial ? "partial bucket" : undefined}
      onUnlock={onUnlock}
      action={drill}
    />
  );
}

/** Spoken text for one bucket: label, figure, partial. */
function bucketValueText(
  data: PlotQueryOutput,
  source: PlotReadoutSource | null,
  index: number,
  locked: boolean,
): string {
  const bucket = data.buckets[index];
  if (!bucket) return "";
  const value = source?.values[index];
  return (
    bucket.label +
    (bucket.isPartial ? ", partial" : "") +
    ", " +
    (value == null ? "no data" : formatPlotValue(value, source!.unit)) +
    (locked ? ", locked" : "")
  );
}

/** Pointer, touch and keyboard wiring shared by the main chart and lanes. */
function useBucketHandlers(
  periods: readonly string[],
  selection: SeriesCursor,
) {
  return {
    onBucketFocus(at: number) {
      const key = periods[at];
      if (key) selection.preview(key);
    },
    onBucketLeave: selection.leave,
    toggle(at: number) {
      const key = periods[at];
      if (!key) return false;
      if (selection.cursor?.locked && selection.cursor.period === key) {
        selection.clear();
        return false;
      }
      selection.lock(key);
      return true;
    },
  };
}

function PlotCanvasBody({
  data,
  periods,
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
  hideRemainder = false,
  negativeKeys,
  averageLine = null,
  yAxisInterval,
  donutCenterLabel,
  emptyMessage = "No data in this window",
  emptyDescription = "Try widening the date range or selecting a different metric.",
  footnote,
  sideBreakdown = false,
  importHorizonDate,
  bandPairs,
  deltaPolarity,
  onBrushRange,
  onInspect,
  onSeriesClick,
  onBucketClick,
  headerControls,
  footer,
  csvFilename,
}: PlotCanvasProps & { periods: readonly string[] }) {
  const tokens = useChartTokens();
  const [internalBreakdownMode, setInternalBreakdownMode] =
    useState<BreakdownDisplayMode>("amount");
  const [internalTrendline, setInternalTrendline] =
    useState<PlotTrendlineMode>(defaultTrendline);
  const [showPivotTable, setShowPivotTable] = useState(false);
  const selection = useSeriesCursor((period) => periods.includes(period));
  const handlers = useBucketHandlers(periods, selection);

  const requestedBreakdownMode =
    controlledBreakdownMode ?? internalBreakdownMode;
  const setBreakdownMode = onBreakdownModeChange ?? setInternalBreakdownMode;
  const trendline = controlledTrendline ?? internalTrendline;
  const setTrendline = onTrendlineChange ?? setInternalTrendline;

  const negativeKeySet = useMemo(
    () => new Set(negativeKeys ?? []),
    [negativeKeys],
  );

  const { plotted, rollups } = useMemo(() => {
    const split = splitRollupSeries(data.series);
    return {
      rollups: split.rollups,
      plotted: hideRemainder
        ? split.plotted.filter((s) => s.role !== "other")
        : split.plotted,
    };
  }, [data.series, hideRemainder]);

  const effectiveLayout = resolveEffectiveLayout(layout, plotted);
  const timeAxis = effectiveLayout !== "donut" && effectiveLayout !== "scatter";
  const shareAllowed = canUseShareLayout(plotted);
  const breakdownMode: BreakdownDisplayMode =
    requestedBreakdownMode === "percent" && !shareAllowed
      ? "amount"
      : requestedBreakdownMode;
  const primaryUnit = plotted[0]?.unit ?? data.series[0]?.unit ?? "count";
  const singleUnit = plotted.every((s) => s.unit === primaryUnit);
  const rollup = useMemo(
    () => rollupForPlotted(plotted, rollups),
    [plotted, rollups],
  );
  const readout = useMemo(
    () =>
      resolvePlotReadout({
        data,
        plotted,
        rollup,
        negativeKeys: negativeKeySet,
      }),
    [data, negativeKeySet, plotted, rollup],
  );

  const styles = useMemo(
    () => resolveSeriesStyles(data.series, tokens),
    [data.series, tokens],
  );
  const seriesById = useMemo(
    () => new Map(data.series.map((s) => [s.id, s])),
    [data.series],
  );

  const { compareTotal, netTotal } = useMemo(
    () =>
      resolveBreakdownTotals({
        data,
        plotted,
        rollup,
        layout: effectiveLayout,
        breakdownMode,
        hideRemainder,
        showNetLine,
        negativeKeys: negativeKeySet,
      }),
    [
      breakdownMode,
      data,
      effectiveLayout,
      hideRemainder,
      negativeKeySet,
      plotted,
      rollup,
      showNetLine,
    ],
  );
  const donut = summarizeDonut(effectiveLayout, plotted);

  const select = (series: PlotSeriesOut, bucketIndex: number | null) => {
    const bucket =
      bucketIndex !== null ? (data.buckets[bucketIndex] ?? null) : null;
    const target: PlotInspectTarget = {
      series,
      bucketIndex: bucket ? bucketIndex : null,
      bucket,
      value: bucket ? (series.values[bucketIndex!] ?? null) : series.total,
      buckets: data.buckets,
    };
    onSeriesClick?.(target);
    if (series.drill) onInspect?.(target);
    if (bucket && bucketIndex !== null) onBucketClick?.(bucketIndex, bucket);
  };
  const canSelect = (series: PlotSeriesOut) =>
    Boolean(onSeriesClick || (onInspect && series.drill));
  const interactive = Boolean(onSeriesClick || onInspect || onBucketClick);

  const summaryRows = useMemo(
    () =>
      buildPlotSummaryRows({
        series: plotted,
        styles,
        singleUnit,
        onSelect: interactive ? (s) => select(s, null) : undefined,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- select reads the latest props
    [interactive, plotted, singleUnit, styles],
  );

  const mainOption = useMemo<EChartsCoreOption | null>(() => {
    if (effectiveLayout === "lanes") return null;
    return buildPlotMainOption({
      data,
      plotted,
      layout: effectiveLayout,
      breakdownMode,
      tokens,
      styles,
      seriesById,
      trendline,
      primaryUnit,
      negativeKeys: negativeKeySet,
      averageLine,
      yAxisInterval,
      donutCenterLabel,
      compareTotal,
      netTotal,
      importHorizonDate,
      bandPairs,
    });
  }, [
    averageLine,
    bandPairs,
    breakdownMode,
    compareTotal,
    data,
    donutCenterLabel,
    effectiveLayout,
    importHorizonDate,
    negativeKeySet,
    netTotal,
    plotted,
    primaryUnit,
    seriesById,
    styles,
    tokens,
    trendline,
    yAxisInterval,
  ]);

  const laneOptions = useMemo<EChartsCoreOption[]>(() => {
    if (effectiveLayout !== "lanes") return [];
    return buildPlotLaneOptions({
      data,
      plotted,
      tokens,
      styles,
      trendline,
      importHorizonDate,
    });
  }, [
    data,
    effectiveLayout,
    importHorizonDate,
    plotted,
    styles,
    tokens,
    trendline,
  ]);

  const handleMainClick = (event: EChartClickEvent) => {
    const hit = resolvePlotClick(event, effectiveLayout, seriesById);
    if (
      timeAxis &&
      typeof event.dataIndex === "number" &&
      !handlers.toggle(event.dataIndex)
    )
      return;
    if (hit?.kind === "series") select(hit.series, hit.bucketIndex);
    if (hit?.kind === "bucket") {
      const bucket = data.buckets[hit.bucketIndex];
      if (bucket) onBucketClick?.(hit.bucketIndex, bucket);
    }
  };
  const brush = onBrushRange
    ? (start: number, end: number) => {
        const from = data.buckets[start];
        const to = data.buckets[end];
        if (from && to) onBrushRange(from, to);
      }
    : undefined;

  if (isPlotEmpty(data, plotted, effectiveLayout, donut.positiveCount)) {
    return (
      <PlotEmptyCard
        title={title}
        subtitle={subtitle}
        footer={footer}
        message={emptyMessage}
        description={emptyDescription}
      />
    );
  }

  const overflowMenu = (
    <PlotOverflowMenu
      canShowTable={effectiveLayout !== "donut"}
      tableLabel={tableToggleLabel(
        showPivotTable,
        effectiveLayout,
        data.granularity,
      )}
      onToggleTable={() => setShowPivotTable((v) => !v)}
      onDownload={() => downloadPlotCsv(data, csvFilename)}
    />
  );

  const rollingLabel = rollingWindowForGranularity(
    data.granularity,
    data.buckets.length,
  ).label;
  const trendlineControl = showsTrendlineToggle({
    layout: effectiveLayout,
    bucketCount: data.buckets.length,
    explicit: showTrendlineToggle,
    controlled: Boolean(onTrendlineChange),
  }) ? (
    <TrendlineToggle
      value={trendline}
      onChange={setTrendline}
      rollingLabel={rollingLabel}
    />
  ) : null;

  if (effectiveLayout === "lanes") {
    return (
      <PlotLanesView
        data={data}
        periods={periods}
        plotted={plotted}
        styles={styles}
        laneOptions={laneOptions}
        title={title}
        subtitle={subtitle}
        controls={
          <>
            {trendlineControl}
            {headerControls}
            {overflowMenu}
          </>
        }
        showPivotTable={showPivotTable}
        selection={selection}
        polarity={deltaPolarity}
        onBrush={brush}
        onSelect={interactive ? select : undefined}
      />
    );
  }

  const scatterR =
    effectiveLayout === "scatter" && plotted.length >= 2
      ? pearsonCorrelation(plotted[0]!.values, plotted[1]!.values)
      : null;
  const shareReason = shareAllowed
    ? null
    : shareLayoutUnavailableReason(plotted);
  const namedCount = plotted.filter((s) => s.role === "named").length;

  const controls = (
    <Row gap="xs" align="center" className="flex-nowrap">
      {effectiveLayout === "breakdown" ? (
        <BreakdownModePicker
          value={breakdownMode}
          onChange={setBreakdownMode}
          amountLabel={amountModeLabel(primaryUnit)}
          percentLabel={hideRemainder ? `% of top ${namedCount}` : "%"}
          shareReason={shareReason}
        />
      ) : null}
      {trendlineControl}
      {headerControls}
      {overflowMenu}
    </Row>
  );

  const total = resolveCardTotal(rollup, plotted, singleUnit);

  const legend = (
    <PlotLegend
      series={plotted}
      styles={styles}
      layout={effectiveLayout}
      breakdownMode={breakdownMode}
      trendline={trendline}
      rollingLabel={rollingLabel}
      showNetTotal={netTotal !== null}
      showCompareTotal={compareTotal !== null}
      compareMode={data.compare}
      scatterR={scatterR}
      partialBucket={data.buckets.find((b) => b.isPartial) ?? null}
      dateTo={data.dateTo}
      omittedDonutNegativeSum={donut.omittedNegativeSum}
      primaryUnit={primaryUnit}
      layoutNote={layoutSwapNote(layout, effectiveLayout, plotted)}
      footnote={footnote}
      onSelectSeries={
        interactive
          ? (s) => {
              if (canSelect(s)) select(s, null);
            }
          : undefined
      }
    />
  );

  const moneySeries =
    singleUnit && (primaryUnit === "usd" || primaryUnit === "currency_cents");
  return (
    <ChartCard
      title={title}
      className={
        moneySeries
          ? "rounded-none border-x-0 px-0 py-2 shadow-none"
          : undefined
      }
      meta={subtitle}
      controls={controls}
      rows={summaryRows}
      rowsLabel={title ?? "Series summary"}
      formatValue={(val) => formatPlotValue(val, primaryUnit)}
      total={total}
      legend={showPivotTable ? undefined : legend}
      footer={footer}
    >
      {showPivotTable ? (
        <PlotPivotTable data={data} series={plotted} styles={styles} />
      ) : mainOption ? (
        <PlotMainChart
          data={data}
          periods={periods}
          plotted={plotted}
          styles={styles}
          option={mainOption}
          readout={readout}
          timeAxis={timeAxis}
          height={height}
          title={title}
          interactive={interactive}
          selection={selection}
          sideBreakdown={sideBreakdown}
          importHorizonDate={importHorizonDate}
          deltaPolarity={deltaPolarity}
          onClick={handleMainClick}
          onBrush={brush}
          canSelect={canSelect}
          select={select}
          onDrill={
            onInspect && readout?.series?.drill
              ? (at) => select(readout.series!, at)
              : undefined
          }
        />
      ) : null}
    </ChartCard>
  );
}

/** The chart with its live header, keyboard scrub and optional side panel. */
function PlotMainChart({
  data,
  periods,
  plotted,
  styles,
  option,
  readout,
  timeAxis,
  height,
  title,
  interactive,
  selection,
  sideBreakdown,
  importHorizonDate,
  deltaPolarity,
  onClick,
  onBrush,
  canSelect,
  select,
  onDrill,
}: {
  data: PlotQueryOutput;
  periods: readonly string[];
  plotted: readonly PlotSeriesOut[];
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  option: EChartsCoreOption;
  readout: PlotReadoutSource | null;
  timeAxis: boolean;
  height: number;
  title?: string;
  interactive: boolean;
  selection: SeriesCursor;
  sideBreakdown: boolean;
  importHorizonDate?: string | null;
  deltaPolarity?: PlotDeltaPolarity;
  onClick: (event: EChartClickEvent) => void;
  onBrush?: (start: number, end: number) => void;
  canSelect: (s: PlotSeriesOut) => boolean;
  select: (s: PlotSeriesOut, i: number | null) => void;
  onDrill?: (index: number) => void;
}) {
  const handlers = useBucketHandlers(periods, selection);
  const cursorAt = cursorIndex(selection, periods);
  const locked = cursorAt >= 0 && (selection.cursor?.locked ?? false);
  const cursorProps = timeAxis
    ? {
        activeBucketIndex: cursorAt < 0 ? null : cursorAt,
        cursorLocked: locked,
        onBucketFocus: handlers.onBucketFocus,
        onBucketLeave: handlers.onBucketLeave,
        brushSelect: Boolean(onBrush),
        onBrushRange: onBrush,
      }
    : {};
  const chart = (
    <div
      className="relative h-[260px] min-w-0 rounded-sm has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-ring sm:h-(--plot-height)"
      style={{ ["--plot-height" as string]: `${height}px` }}
      onPointerLeave={timeAxis ? selection.leave : undefined}
    >
      {timeAxis ? (
        <ScrubRange
          periods={periods}
          selection={selection}
          label={(title ?? "Chart") + " period"}
          valueText={bucketValueText(
            data,
            readout,
            cursorAt < 0 ? periods.length - 1 : cursorAt,
            locked,
          )}
        />
      ) : null}
      <EChart
        option={option}
        ariaLabel={title ?? "Chart"}
        interactive={interactive || timeAxis}
        onClick={interactive || timeAxis ? onClick : undefined}
        {...cursorProps}
      />
    </div>
  );
  if (!timeAxis || !readout) return chart;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <PlotReadout
        data={data}
        source={readout}
        index={cursorAt}
        locked={locked}
        multiple={plotted.length > 1 && readout.kind === "series"}
        importHorizonDate={importHorizonDate}
        polarity={deltaPolarity}
        onUnlock={selection.clear}
        onDrill={onDrill}
      />
      {sideBreakdown ? (
        <SideBreakdown
          data={data}
          plotted={plotted}
          styles={styles}
          index={cursorAt}
          canSelect={canSelect}
          select={select}
        >
          {chart}
        </SideBreakdown>
      ) : (
        chart
      )}
    </div>
  );
}

/**
 * The ≥780px Spending inspector: every series at the cursor's bucket (or the
 * window totals while idle), largest first, each a drill link. Hidden below
 * 780px of viewport width, where the chart takes the full width.
 */
function SideBreakdown({
  data,
  plotted,
  styles,
  index,
  canSelect,
  select,
  children,
}: {
  data: PlotQueryOutput;
  plotted: readonly PlotSeriesOut[];
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  index: number;
  canSelect: (s: PlotSeriesOut) => boolean;
  select: (s: PlotSeriesOut, i: number | null) => void;
  children: ReactNode;
}) {
  const bucket = index >= 0 ? data.buckets[index] : undefined;
  const valueOf = (s: PlotSeriesOut) =>
    bucket ? (s.values[index] ?? null) : s.total;
  const rows = [...plotted]
    .map((s) => ({ s, value: valueOf(s) }))
    .sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity));
  return (
    <div className="@container/plot">
      <div className="grid gap-2 min-[780px]:grid-cols-[minmax(0,1fr)_200px]">
        {children}
        <section
          aria-label={
            bucket
              ? `Breakdown for ${bucket.label}`
              : "Breakdown for the window"
          }
          className="hidden min-w-0 border-l border-border pl-3 text-xs min-[780px]:block"
        >
          <p className="py-1 font-mono font-semibold text-foreground-strong tabular-nums">
            {bucket
              ? bucket.label + (bucket.isPartial ? " · partial" : "")
              : "Window"}
          </p>
          <ul className="flex max-h-[300px] flex-col overflow-auto border-t border-border">
            {rows.map(({ s, value }) => {
              const style = styles.get(s.id);
              const label = (
                <span className="flex min-w-0 items-center gap-1.5">
                  <ChartSwatch
                    color={style?.color ?? "var(--muted-foreground)"}
                    pattern={style?.pattern ?? undefined}
                  />
                  <span className="truncate">{seriesDisplayLabel(s)}</span>
                </span>
              );
              return (
                <li
                  key={s.id}
                  className="flex min-h-7 items-center justify-between gap-2 border-b border-border/60"
                >
                  {canSelect(s) && value != null ? (
                    <button
                      type="button"
                      className="min-w-0 text-left text-link hover:underline"
                      onClick={() => select(s, bucket ? index : null)}
                    >
                      {label}
                    </button>
                  ) : (
                    label
                  )}
                  <span className="shrink-0 font-mono tabular-nums">
                    {formatPlotValue(value, s.unit, true)}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      </div>
    </div>
  );
}

function LaneHeading({
  s,
  style,
}: {
  s: PlotSeriesOut;
  style: PlotSeriesStyle | undefined;
}) {
  const MetricIcon = !s.breakdownKey ? PLOT_METRIC_ICONS[s.metric] : null;
  return (
    <Row gap="xs" align="center">
      <ChartSwatch
        color={style?.color ?? "var(--muted-foreground)"}
        pattern={style?.pattern ?? undefined}
      />
      {MetricIcon ? (
        <MetricIcon
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden
        />
      ) : null}
      <span className="text-sm font-medium text-foreground-strong">
        {seriesDisplayLabel(s)}
      </span>
    </Row>
  );
}

/** A lane header's figure: the window total idle, the cursor bucket active. */
function LaneFigure({
  data,
  s,
  index,
  polarity,
}: {
  data: PlotQueryOutput;
  s: PlotSeriesOut;
  index: number;
  polarity?: PlotDeltaPolarity;
}) {
  const bucket = index >= 0 ? data.buckets[index] : undefined;
  if (!bucket) {
    const delta = formatPlotDelta(s.total, s.compareTotal, s.unit);
    return (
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
    );
  }
  const value = s.values[index] ?? null;
  const prior = priorBucketValue(s.values, index);
  const delta = prior ? formatPlotDelta(value, prior.value, s.unit) : null;
  const tone = deltaTone(delta?.direction, polarity);
  return (
    <Row gap="xs" align="baseline">
      <span className="font-mono text-xs text-muted-foreground tabular-nums">
        {bucket.label}
        {bucket.isPartial ? " · partial" : ""}
      </span>
      <span className="font-mono text-sm font-medium text-foreground-strong tabular-nums">
        {value == null ? "No data" : formatPlotValue(value, s.unit)}
      </span>
      {delta ? (
        <span
          className={
            "font-mono text-xs tabular-nums " +
            (tone === "positive"
              ? "text-positive"
              : tone === "destructive"
                ? "text-destructive"
                : "text-muted-foreground")
          }
        >
          {delta.text}
        </span>
      ) : null}
    </Row>
  );
}

/** Synced timeline lanes: one aligned ECharts lane per series on one cursor. */
function PlotLanesView({
  data,
  periods,
  plotted,
  styles,
  laneOptions,
  title,
  subtitle,
  controls,
  showPivotTable,
  selection,
  polarity,
  onBrush,
  onSelect,
}: {
  data: PlotQueryOutput;
  periods: readonly string[];
  plotted: readonly PlotSeriesOut[];
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  laneOptions: readonly EChartsCoreOption[];
  title?: string;
  subtitle?: string;
  controls: ReactNode;
  showPivotTable: boolean;
  selection: SeriesCursor;
  polarity?: PlotDeltaPolarity;
  onBrush?: (start: number, end: number) => void;
  onSelect?: (series: PlotSeriesOut, bucketIndex: number | null) => void;
}) {
  const lastNonEmptyIdx = lastNonEmptyLaneIndex(plotted);
  const handlers = useBucketHandlers(periods, selection);
  const index = cursorIndex(selection, periods);
  const locked = index >= 0 && (selection.cursor?.locked ?? false);
  const bucket = index >= 0 ? data.buckets[index] : undefined;
  const spoken =
    (bucket ?? data.buckets.at(-1))?.label +
    ": " +
    plotted
      .map(
        (s) =>
          seriesDisplayLabel(s) +
          " " +
          formatPlotValue(
            s.values[index < 0 ? periods.length - 1 : index],
            s.unit,
          ),
      )
      .join(", ") +
    (locked ? ", locked" : "");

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
          {locked && bucket ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={selection.clear}
              className="px-2 font-sans"
            >
              Unlock {bucket.label}
            </Button>
          ) : null}
          {controls}
        </Row>
      </Row>

      {showPivotTable ? (
        <PlotPivotTable data={data} series={plotted} styles={styles} />
      ) : (
        <div className="relative rounded-sm has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-ring">
          <ScrubRange
            periods={periods}
            selection={selection}
            label={(title ?? "Timeline lanes") + " period"}
            valueText={spoken}
          />
          <Stack gap="xs">
            {plotted.map((s, idx) => {
              const style = styles.get(s.id);
              if (!hasAnyFiniteValue([s])) {
                return (
                  <Panel tone="default" flush key={s.id} className="px-4 py-2">
                    <Row justify="between" align="center" className="gap-2">
                      <LaneHeading s={s} style={style} />
                      <span className="text-xs text-muted-foreground">
                        No readings in this window
                      </span>
                    </Row>
                  </Panel>
                );
              }
              return (
                <Panel tone="default" flush key={s.id} className="px-4 py-3">
                  <Row
                    justify="between"
                    align="baseline"
                    className="mb-1 flex-wrap gap-x-2"
                  >
                    <Row gap="xs" align="center">
                      <LaneHeading s={s} style={style} />
                      <span className="text-xs text-muted-foreground">
                        {s.aggregation}
                      </span>
                    </Row>
                    <span aria-hidden="true">
                      <LaneFigure
                        data={data}
                        s={s}
                        index={index}
                        polarity={polarity}
                      />
                    </span>
                  </Row>
                  <div
                    style={{ height: idx === lastNonEmptyIdx ? 132 : 112 }}
                    onPointerLeave={selection.leave}
                  >
                    <EChart
                      option={laneOptions[idx]!}
                      ariaLabel={`${s.label} timeline lane`}
                      interactive
                      activeBucketIndex={index < 0 ? null : index}
                      cursorLocked={locked}
                      onBucketFocus={handlers.onBucketFocus}
                      onBucketLeave={handlers.onBucketLeave}
                      brushSelect={Boolean(onBrush)}
                      onBrushRange={onBrush}
                      onClick={(e) => {
                        if (isAuxSeriesId(e.seriesId)) return;
                        const at =
                          typeof e.dataIndex === "number" ? e.dataIndex : null;
                        if (at !== null && !handlers.toggle(at)) return;
                        onSelect?.(s, at);
                      }}
                    />
                  </div>
                </Panel>
              );
            })}
          </Stack>
        </div>
      )}
    </Stack>
  );
}
