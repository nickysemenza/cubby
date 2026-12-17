import type {
  PlotBucket,
  PlotLayoutMode,
  PlotQueryOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";
import { type ReactNode, useId, useMemo, useState } from "react";

import { useChartTokens } from "~/lib/chart-theme";
import { ChartCard, ChartSwatch } from "~/ui/data-ink/chart-card";
import {
  EChart,
  type EChartClickEvent,
  type EChartsCoreOption,
} from "~/ui/data-ink/echarts";
import { StaticTable } from "~/ui/data-ink/table/static-table";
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
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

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
  lastNonEmptyLaneIndex,
  resolveSeriesStyles,
  type BreakdownDisplayMode,
  type PlotSeriesStyle,
} from "./plot-options";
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
  /** Optional external ECharts group id to sync crosshairs across sibling cards. */
  connectGroup?: string;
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
 * The shared analytics chart: picks a safe layout from series roles and
 * additivity, draws it with Orchard tokens, and reports selections through
 * `onInspect` / `onSeriesClick` / `onBucketClick`.
 */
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
  hideRemainder = false,
  negativeKeys,
  averageLine = null,
  yAxisInterval,
  donutCenterLabel,
  emptyMessage = "No data in this window",
  emptyDescription = "Try widening the date range or selecting a different metric.",
  footnote,
  connectGroup: externalConnectGroup,
  onInspect,
  onSeriesClick,
  onBucketClick,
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
    });
  }, [
    averageLine,
    breakdownMode,
    compareTotal,
    data,
    donutCenterLabel,
    effectiveLayout,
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
      seriesById,
      trendline,
    });
  }, [data, effectiveLayout, plotted, seriesById, styles, tokens, trendline]);

  const handleMainClick = (event: EChartClickEvent) => {
    const hit = resolvePlotClick(event, effectiveLayout, seriesById);
    if (hit?.kind === "series") select(hit.series, hit.bucketIndex);
    if (hit?.kind === "bucket") {
      const bucket = data.buckets[hit.bucketIndex];
      if (bucket) onBucketClick?.(hit.bucketIndex, bucket);
    }
  };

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
        connectGroup={connectGroup}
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
      ) : (
        <PeriodPlot
          netTotal={netTotal}
          compareTotal={compareTotal}
          data={data}
          plotted={plotted}
          styles={styles}
          canSelect={canSelect}
          select={select}
          inspectPeriod={
            moneySeries && ["breakdown", "overlay"].includes(effectiveLayout)
          }
        >
          {(onFocus) => (
            <div
              className="h-[260px] min-w-0 sm:h-(--plot-height)"
              style={{ ["--plot-height" as string]: `${height}px` }}
            >
              {mainOption ? (
                <EChart
                  option={mainOption}
                  onBucketFocus={onFocus}
                  group={externalConnectGroup}
                  ariaLabel={title ?? "Chart"}
                  interactive={interactive}
                  onClick={interactive ? handleMainClick : undefined}
                />
              ) : null}
            </div>
          )}
        </PeriodPlot>
      )}
    </ChartCard>
  );
}

function PeriodPlot({
  netTotal,
  compareTotal,
  data,
  plotted,
  styles,
  canSelect,
  select,
  inspectPeriod,
  children,
}: {
  data: PlotQueryOutput;
  plotted: readonly PlotSeriesOut[];
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  canSelect: (s: PlotSeriesOut) => boolean;
  select: (s: PlotSeriesOut, i: number) => void;
  inspectPeriod: boolean;
  netTotal: (number | null)[] | null;
  compareTotal: (number | null)[] | null;
  children: (focus?: (index: number) => void) => ReactNode;
}) {
  const [focusKey, setFocusKey] = useState<string>();
  const focused = data.buckets.findIndex((b) => b.key === focusKey);
  const period = focused < 0 ? data.buckets.length - 1 : focused;
  const bucket = data.buckets[period];
  if (!inspectPeriod || !bucket) return children();
  const compare = plotted.some((s) => s.compareValues != null);
  const numeric = "text-right font-mono tabular-nums";
  const unit = plotted[0]?.unit;
  const total = netTotal?.[period];
  const prior = compareTotal?.[period];
  return (
    <div className="@container/plot">
      <div className="grid gap-2 @min-[780px]/plot:grid-cols-[minmax(0,1fr)_19rem]">
        {children((i) => setFocusKey(data.buckets[i]?.key))}
        <div className="min-w-0 border-border text-xs @min-[780px]/plot:border-l @min-[780px]/plot:pl-3">
          <div className="flex items-center justify-between py-1">
            <Button
              variant="ghost"
              size="sm"
              aria-label="Previous period"
              disabled={period === 0}
              onClick={() => setFocusKey(data.buckets[period - 1]?.key)}
            >
              ‹
            </Button>
            <strong>
              {bucket.label}
              {bucket.isPartial ? " · Partial" : ""}
            </strong>
            <Button
              variant="ghost"
              size="sm"
              aria-label="Next period"
              disabled={period === data.buckets.length - 1}
              onClick={() => setFocusKey(data.buckets[period + 1]?.key)}
            >
              ›
            </Button>
          </div>

          {unit && total != null && (
            <div className="flex flex-wrap items-baseline justify-between gap-1 border-y border-border py-1.5">
              <span>
                Net{" "}
                <span className="font-mono text-sm tabular-nums">
                  {formatPlotValue(total, unit)}
                </span>
              </span>
              {prior != null && (
                <span className="text-muted-foreground">
                  {total > prior ? "+" : ""}
                  {formatPlotValue(total - prior, unit)} vs{" "}
                  {data.compare === "prior_year" ? "prior year" : "prior"}
                </span>
              )}
            </div>
          )}
          <StaticTable
            rows={plotted}
            rowKey={(s) => s.id}
            containerClassName="max-h-64 overflow-auto"
            cellClassName="px-1 py-1 text-xs"
            headClassName="px-1 text-xs"
            columns={[
              {
                id: "series",
                header: "Series",
                cell: (s) => {
                  const style = styles.get(s.id);
                  const label = (
                    <>
                      <ChartSwatch
                        color={style?.color ?? "var(--muted-foreground)"}
                        pattern={style?.pattern ?? undefined}
                      />{" "}
                      {seriesDisplayLabel(s)}
                    </>
                  );
                  return canSelect(s) && s.values[period] != null ? (
                    <button
                      className="text-left text-link hover:underline"
                      type="button"
                      onClick={() => select(s, period)}
                    >
                      {label}
                    </button>
                  ) : (
                    label
                  );
                },
              },
              {
                id: "amount",
                header: "Amount",
                headClassName: "text-right",
                cellClassName: numeric,
                cell: (s) => formatPlotValue(s.values[period], s.unit),
              },
              {
                id: "prior",
                header: data.compare === "prior_year" ? "Prior year" : "Prior",
                hidden: !compare,
                headClassName: "text-right",
                cellClassName: numeric,
                cell: (s) => formatPlotValue(s.compareValues?.[period], s.unit),
              },
            ]}
          />
        </div>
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

/** Synced timeline lanes: one aligned ECharts lane per series, crosshairs connected. */
function PlotLanesView({
  data,
  plotted,
  styles,
  laneOptions,
  title,
  subtitle,
  controls,
  showPivotTable,
  connectGroup,
  onSelect,
}: {
  data: PlotQueryOutput;
  plotted: readonly PlotSeriesOut[];
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  laneOptions: readonly EChartsCoreOption[];
  title?: string;
  subtitle?: string;
  controls: ReactNode;
  showPivotTable: boolean;
  connectGroup: string;
  onSelect?: (series: PlotSeriesOut, bucketIndex: number | null) => void;
}) {
  const lastNonEmptyIdx = lastNonEmptyLaneIndex(plotted);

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
          {controls}
        </Row>
      </Row>

      {showPivotTable ? (
        <PlotPivotTable data={data} series={plotted} styles={styles} />
      ) : (
        <Stack gap="xs">
          {plotted.map((s, idx) => {
            const style = styles.get(s.id);
            if (!hasAnyFiniteValue([s])) {
              return (
                <SunroomSheet key={s.id} className="px-4 py-2">
                  <Row justify="between" align="center" className="gap-2">
                    <LaneHeading s={s} style={style} />
                    <span className="text-xs text-muted-foreground">
                      No readings in this window
                    </span>
                  </Row>
                </SunroomSheet>
              );
            }
            const delta = formatPlotDelta(s.total, s.compareTotal, s.unit);
            return (
              <SunroomSheet key={s.id} className="px-4 py-3">
                <Row justify="between" align="baseline" className="mb-1">
                  <Row gap="xs" align="center">
                    <LaneHeading s={s} style={style} />
                    <span className="text-xs text-muted-foreground">
                      {s.aggregation}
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
                <div style={{ height: idx === lastNonEmptyIdx ? 132 : 112 }}>
                  <EChart
                    option={laneOptions[idx]!}
                    group={connectGroup}
                    ariaLabel={`${s.label} timeline lane`}
                    interactive={Boolean(onSelect)}
                    onClick={
                      onSelect
                        ? (e) => {
                            if (isAuxSeriesId(e.seriesId)) return;
                            onSelect(
                              s,
                              typeof e.dataIndex === "number"
                                ? e.dataIndex
                                : null,
                            );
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
