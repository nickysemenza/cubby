import type {
  PlotBucket,
  PlotLayoutMode,
  PlotQueryOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";
import { type ReactNode, useMemo, useState } from "react";

import { useChartTokens } from "~/lib/chart-theme";
import { formatCount } from "~/lib/number-format";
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

import type { ExploreHighlight } from "./explore-state";
import { canInspectPlotSeries } from "./plot-evidence-inspector-model";
import {
  downloadPlotCsv,
  formatPlotDelta,
  formatPlotValue,
} from "./plot-format";
import {
  resolveLaneHighlight,
  resolvePlotHighlight,
  type PlotHighlightResolution,
} from "./plot-highlight";
import { PLOT_METRIC_ICONS } from "./plot-icons";
import {
  canUseShareLayout,
  formatSeriesSampleCount,
  hasAnyFiniteValue,
  isAuxSeriesId,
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
  SeriesCompareNote,
  buildPlotSummaryRows,
  seriesCompareSuggestedText,
  seriesDisplayLabel,
} from "./plot-legend";
import {
  buildPlotLaneOptions,
  buildPlotMainOption,
  importHorizonIndex,
  isBarSeriesForPlot,
  lastNonEmptyLaneIndex,
  resolveNormalizedIndexBase,
  resolveOverlayLegendState,
  resolveSeriesStyles,
  shortPlainDate,
  type BreakdownDisplayMode,
  type PlotBandPair,
  type PlotSeriesStyle,
  type PlotSharedYExtent,
} from "./plot-options";
import {
  priorBucketValue,
  readSeriesBucketMeta,
  resolvePlotReadout,
  type PlotReadoutSource,
} from "./plot-readout";
import {
  PlotRelationshipView,
  type PlotRelationshipContext,
  type PlotRelationshipPairInspection,
  type PlotRelationshipState,
} from "./plot-relationship";
import {
  DEFAULT_PLOT_GAP_MODE,
  findInternalGaps,
  findSingleInternalGaps,
  isGapBridgeEligible,
  isLonePoint,
  isModeledTrendMetric,
  resolveFocusBounds,
  resolveLogScaleEligibility,
  resolveYAxisScale,
  type PlotGapMode,
  type PlotScaleMode,
} from "./plot-scale";
import {
  buildTrendlineSeries,
  rollingWindowForGranularity,
  type BuiltTrendlineSeries,
  type PlotTrendlineMode,
} from "./plot-trendline";
import {
  resolveSeriesDisplay,
  type ResolvedSeriesDisplay,
  type SeriesDisplay,
} from "./series-display";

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
  /** Hide the canvas picker when its host controls the available modes. */
  showBreakdownModePicker?: boolean;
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
  /** Optional controlled Y-axis scale mode (`auto`, `linear`, `zero`, `log`, `focus`). */
  scaleMode?: PlotScaleMode;
  defaultScaleMode?: PlotScaleMode;
  onScaleModeChange?: (mode: PlotScaleMode) => void;
  /** Optional controlled gap mode (`bridge_all` default for continuous series, `bridge_single`, or `open`). */
  gapMode?: PlotGapMode;
  defaultGapMode?: PlotGapMode;
  onGapModeChange?: (mode: PlotGapMode) => void;
  /** Enable rich floating numeric tooltips on time-series charts (defaults to false; readout stays in header). */
  showFloatingTooltip?: boolean;
  /** Controlled URL-serializable state for Relationship (`scatter`) mode. */
  relationship?: PlotRelationshipState;
  onRelationshipChange?: (next: PlotRelationshipState) => void;
  /** Member and date-basis context shown in Relationship mode. */
  relationshipContext?: PlotRelationshipContext;
  /** Invoked when the user inspects a paired point in Relationship mode. */
  onInspectPair?: (target: PlotRelationshipPairInspection) => void;
  /** Optional linked highlight from Explore desk; emphasizes compatible marks without changing axes or totals. */
  highlight?: ExploreHighlight | null;
  highlightPanelId?: string;
  /** Per-series display overrides keyed by `requestId` (smoothing/fit, gap, scale, comparison). */
  seriesDisplay?: SeriesDisplay;
  /** Optional shared Y-axis bounds applied by synchronized small multiples (`PlotFacets`). */
  sharedYExtent?: PlotSharedYExtent | null;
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
  scaleControls,
  gapControl,
}: {
  canShowTable: boolean;
  tableLabel: string;
  onToggleTable: () => void;
  onDownload: () => void;
  scaleControls?: {
    mode: PlotScaleMode;
    onChange: (mode: PlotScaleMode) => void;
    logDisabledReason: string | null;
    focusDisabledReason: string | null;
  };
  gapControl?: {
    mode: PlotGapMode;
    onChange: (mode: PlotGapMode) => void;
  };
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
        {scaleControls ? (
          <>
            <DropdownMenuItem onClick={() => scaleControls.onChange("auto")}>
              Scale: Auto{scaleControls.mode === "auto" ? " ✓" : ""}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => scaleControls.onChange("zero")}>
              Scale: Zero-based{scaleControls.mode === "zero" ? " ✓" : ""}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => scaleControls.onChange("linear")}>
              Scale: Local linear{scaleControls.mode === "linear" ? " ✓" : ""}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={Boolean(scaleControls.logDisabledReason)}
              title={scaleControls.logDisabledReason ?? undefined}
              onClick={() => scaleControls.onChange("log")}
            >
              Scale: Log (positive only)
              {scaleControls.mode === "log" ? " ✓" : ""}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={Boolean(scaleControls.focusDisabledReason)}
              title={scaleControls.focusDisabledReason ?? undefined}
              onClick={() => scaleControls.onChange("focus")}
            >
              Scale: Focus range{scaleControls.mode === "focus" ? " ✓" : ""}
            </DropdownMenuItem>
          </>
        ) : null}
        {gapControl ? (
          <DropdownMenuItem
            onClick={() =>
              gapControl.onChange(
                gapControl.mode === "open" ? "bridge_all" : "open",
              )
            }
          >
            {gapControl.mode === "open"
              ? "Connect gaps (approx)"
              : "Keep gaps open"}
          </DropdownMenuItem>
        ) : null}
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
  negativeKeySet: ReadonlySet<string>,
): string | null {
  if (requested === "auto" || requested === effective) return null;
  if (requested === "donut") {
    const reason = (
      shareLayoutUnavailableReason(plotted, negativeKeySet) ??
      "nothing to divide"
    ).replace(/\.$/, "");
    return `Share bars unavailable: ${reason}. Showing ${LAYOUT_NOUN[effective]}.`;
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

function bucketDateSpanLabel(bucket: PlotBucket): string {
  if (bucket.start === bucket.end) return bucket.label;
  return `${bucket.label} (${shortPlainDate(bucket.start)}–${shortPlainDate(bucket.end)})`;
}

function bucketStatus(bucket: PlotBucket, locked: boolean): string {
  return (
    (locked ? "Locked · " : "Scrub · ") +
    bucketDateSpanLabel(bucket) +
    (bucket.isPartial ? " · partial" : "")
  );
}

function formatReadoutBucketContext(opts: {
  data: PlotQueryOutput;
  source: PlotReadoutSource;
  index: number;
  bucket: PlotBucket;
  primaryTrend: BuiltTrendlineSeries | null;
  showCompare?: boolean;
}): string | undefined {
  const { data, source, index, bucket, primaryTrend } = opts;
  const parts: string[] = [];

  if (primaryTrend) {
    const modeled = primaryTrend.values[index];
    if (modeled !== null && modeled !== undefined) {
      const winCount = primaryTrend.sampleCounts?.[index];
      const cov =
        winCount !== undefined && primaryTrend.windowSize !== undefined
          ? ` (${formatCount(winCount)}/${formatCount(primaryTrend.windowSize)})`
          : "";
      parts.push(
        `${primaryTrend.label}: ${formatPlotValue(modeled, source.unit)}${cov}`,
      );
    }
  }

  const compareVal =
    opts.showCompare !== false && data.compare !== "none"
      ? (source.compareValues?.[index] ?? null)
      : null;
  if (compareVal !== null) {
    parts.push(
      `${compareNoun(data)}: ${formatPlotValue(compareVal, source.unit)}`,
    );
  }

  if (source.series) {
    const meta = readSeriesBucketMeta(source.series, index);
    if (meta.sampleCount !== null) {
      const sampleText = formatSeriesSampleCount(
        source.series,
        meta.sampleCount,
      );
      parts.push(
        meta.eligibleCount !== null && meta.eligibleCount > 0
          ? `${sampleText} of ${formatCount(meta.eligibleCount)}`
          : sampleText,
      );
    }
    if (meta.quality && meta.quality !== "observed") {
      parts.push(meta.quality);
    }
  }

  if (bucket.isPartial) {
    parts.push(`through ${shortPlainDate(data.dateTo)}`);
  }

  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * The Robinhood header: the window figure (and its change against the
 * compare range) while idle; the cursor bucket's figure, modeled trend,
 * comparison baseline, delta, and coverage while scrubbing or locked, with a
 * drill link when locked.
 */
function PlotReadout({
  data,
  source,
  index,
  locked,
  multiple,
  primaryTrend,
  showCompare = true,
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
  primaryTrend: BuiltTrendlineSeries | null;
  showCompare?: boolean;
  importHorizonDate?: string | null;
  polarity?: PlotDeltaPolarity;
  onUnlock: () => void;
  onDrill?: (index: number) => void;
}) {
  const bucket = index >= 0 ? data.buckets[index] : undefined;
  const named =
    multiple && source.series ? seriesDisplayLabel(source.series) + " " : "";
  if (!bucket) {
    const delta = showCompare
      ? formatPlotDelta(source.total, source.compareTotal, source.unit)
      : null;
    return (
      <LiveReadout
        state="idle"
        status={
          source.kind === "sum" && source.aggregation === "avg"
            ? "Window avg"
            : source.kind === "series" && source.series?.aggregation !== "sum"
              ? `Window ${source.series?.aggregation ?? ""}`.trim()
              : "Window total"
        }
        value={named + formatPlotValue(source.total, source.unit)}
        delta={
          delta
            ? [
                `${delta.pctText ?? delta.text} vs ${compareNoun(data)}`,
                source.series && seriesCompareSuggestedText(source.series),
              ]
                .filter(Boolean)
                .join(" · ")
            : undefined
        }
        deltaTone={deltaTone(delta?.direction, polarity)}
        context={windowContext(data, importHorizonDate)}
      />
    );
  }
  const value = source.values[index] ?? null;
  const compareVal =
    showCompare && data.compare !== "none"
      ? (source.compareValues?.[index] ?? null)
      : null;
  const compareDelta =
    compareVal !== null
      ? formatPlotDelta(value, compareVal, source.unit)
      : null;
  const prior = priorBucketValue(source.values, index);
  const priorDelta = prior
    ? formatPlotDelta(value, prior.value, source.unit)
    : null;
  const activeDelta = compareDelta ?? priorDelta;
  const activeDeltaLabel = compareDelta
    ? `${compareDelta.text}${compareDelta.pctText ? ` (${compareDelta.pctText})` : ""} vs ${compareNoun(data)}`
    : priorDelta
      ? `${priorDelta.text} vs ${data.buckets[prior!.index]?.label ?? "prior"}`
      : undefined;

  const drill =
    locked &&
    onDrill &&
    source.series &&
    canInspectPlotSeries(source.series) &&
    value != null ? (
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
      delta={activeDeltaLabel}
      deltaTone={deltaTone(activeDelta?.direction, polarity)}
      context={formatReadoutBucketContext({
        data,
        source,
        index,
        bucket,
        primaryTrend,
        showCompare,
      })}
      onUnlock={onUnlock}
      action={drill}
    />
  );
}

/** Spoken text for one bucket: date span, raw value, modeled value, comparison, coverage, lock state. */
function bucketValueText(
  data: PlotQueryOutput,
  source: PlotReadoutSource | null,
  primaryTrend: BuiltTrendlineSeries | null,
  index: number,
  locked: boolean,
  showCompare = true,
): string {
  const bucket = data.buckets[index];
  if (!bucket) return "";
  const parts: string[] = [bucketDateSpanLabel(bucket)];
  if (bucket.isPartial) parts.push("partial");
  const value = source?.values[index];
  if (source) {
    parts.push(value == null ? "no data" : formatPlotValue(value, source.unit));
    const modeled = primaryTrend?.values[index];
    if (primaryTrend && modeled !== null && modeled !== undefined) {
      parts.push(
        `${primaryTrend.label} ${formatPlotValue(modeled, source.unit)}`,
      );
    }
    const compareVal =
      showCompare && data.compare !== "none"
        ? (source.compareValues?.[index] ?? null)
        : null;
    if (compareVal !== null) {
      parts.push(
        `${compareNoun(data)} ${formatPlotValue(compareVal, source.unit)}`,
      );
    }
    if (source.series) {
      const meta = readSeriesBucketMeta(source.series, index);
      if (meta.sampleCount !== null) {
        parts.push(formatSeriesSampleCount(source.series, meta.sampleCount));
      }
    }
  }
  if (locked) parts.push("locked");
  return parts.join(", ");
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
  };
}

function buildPlotInspectTarget(
  data: PlotQueryOutput,
  series: PlotSeriesOut,
  bucketIndex: number | null,
): PlotInspectTarget {
  const bucket =
    bucketIndex !== null ? (data.buckets[bucketIndex] ?? null) : null;
  return {
    series,
    bucketIndex: bucket ? bucketIndex : null,
    bucket,
    value: bucket ? (series.values[bucketIndex!] ?? null) : series.total,
    buckets: data.buckets,
  };
}

function createPlotSelectionHandlers(opts: {
  data: PlotQueryOutput;
  onSeriesClick?: (target: PlotInspectTarget) => void;
  onInspect?: (target: PlotInspectTarget) => void;
  onBucketClick?: (bucketIndex: number, bucket: PlotBucket) => void;
}) {
  const { data, onSeriesClick, onInspect, onBucketClick } = opts;
  const select = (series: PlotSeriesOut, bucketIndex: number | null) => {
    const target = buildPlotInspectTarget(data, series, bucketIndex);
    if (onSeriesClick) {
      onSeriesClick(target);
    } else if (canInspectPlotSeries(series)) {
      onInspect?.(target);
    }
    if (target.bucket && target.bucketIndex !== null) {
      onBucketClick?.(target.bucketIndex, target.bucket);
    }
  };
  const drillSeries = (series: PlotSeriesOut, bucketIndex: number | null) => {
    if (!canInspectPlotSeries(series)) return;
    const target = buildPlotInspectTarget(data, series, bucketIndex);
    (onInspect ?? onSeriesClick)?.(target);
  };
  const canSelect = (series: PlotSeriesOut) =>
    Boolean(onSeriesClick || (onInspect && canInspectPlotSeries(series)));
  return {
    select,
    drillSeries,
    canSelect,
    canDrillAny: Boolean(onInspect || onSeriesClick),
    interactive: Boolean(onSeriesClick || onInspect || onBucketClick),
  };
}

/**
 * Resolve cursor lock state when a time-axis bucket is tapped/clicked.
 * Returns `true` when the caller should proceed with selection/drill, or `false`
 * when the tap unlocked the bucket and should stop.
 */
function commitTimeBucketTap(opts: {
  at: number;
  periods: readonly string[];
  selection: SeriesCursor;
  series: PlotSeriesOut | null;
  hasSeriesClick: boolean;
  highlightResolution: PlotHighlightResolution;
}): boolean {
  const {
    at,
    periods,
    selection,
    series,
    hasSeriesClick,
    highlightResolution,
  } = opts;
  const key = periods[at];
  const alreadyLocked = Boolean(
    key && selection.cursor?.locked && selection.cursor.period === key,
  );
  if (alreadyLocked) {
    if (series && hasSeriesClick) {
      const sameHighlight =
        highlightResolution.hasMatch &&
        highlightResolution.matchedSeriesIds.size === 1 &&
        highlightResolution.matchedSeriesIds.has(series.id) &&
        highlightResolution.matchedBucketIndex === at;
      if (sameHighlight && !canInspectPlotSeries(series)) {
        selection.clear();
        return false;
      }
      return true;
    }
    selection.clear();
    return false;
  }
  if (key) selection.lock(key);
  return true;
}

function formatIndexBaseNote(
  effectiveLayout: EffectivePlotLayout,
  plotted: readonly PlotSeriesOut[],
  buckets: PlotQueryOutput["buckets"],
): string | null {
  if (effectiveLayout !== "normalized") return null;
  const bases = plotted.map((s) => ({
    s,
    base: resolveNormalizedIndexBase(s, buckets),
  }));
  const valid = bases.filter((b) => b.base !== null);
  const invalid = bases.filter((b) => b.base === null);
  const parts: string[] = [];
  if (valid.length > 0) {
    const uniqueLabels = [...new Set(valid.map((b) => b.base!.baseLabel))];
    parts.push(
      uniqueLabels.length === 1
        ? `Index = 100 at ${uniqueLabels[0]}`
        : `Indexed to 100 at first non-zero bucket`,
    );
  }
  if (invalid.length > 0) {
    parts.push(
      `${invalid.map((b) => b.s.label).join(", ")} cannot be indexed from zero`,
    );
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function formatGapBridgeNote(
  active: boolean,
  mode: PlotGapMode,
): string | null {
  if (!active) return null;
  return mode === "bridge_single"
    ? "Dashed segments bridge single-bucket gaps only; no values are inserted."
    : "Dashed segments approximate unmeasured gaps; no values are inserted.";
}

function formatLinearTrendNote(
  trendline: PlotTrendlineMode,
  primaryTrend: BuiltTrendlineSeries | null,
  series: PlotSeriesOut | null | undefined,
  granularity: PlotQueryOutput["granularity"],
): string | null {
  if (
    trendline !== "linear" ||
    !primaryTrend ||
    primaryTrend.slopePerBucket === undefined ||
    primaryTrend.rSquared === undefined ||
    !series
  ) {
    return null;
  }
  const sign =
    primaryTrend.slopePerBucket > 0
      ? "+"
      : primaryTrend.slopePerBucket < 0
        ? "−"
        : "";
  const slopeVal = formatPlotValue(
    Math.abs(primaryTrend.slopePerBucket),
    series.unit,
    true,
  );
  return `Linear trend: ${sign}${slopeVal}/${granularity} · R² = ${formatCount(primaryTrend.rSquared, 2)}`;
}

function laneFocus(series: PlotSeriesOut) {
  return resolveFocusBounds([series], {
    barsPresent: isBarSeriesForPlot(series),
  });
}
function LaneFocusNotices({
  series,
  panelScaleMode,
  resolvedDisplayById,
  onReset,
}: {
  series: readonly PlotSeriesOut[];
  panelScaleMode: PlotScaleMode;
  resolvedDisplayById: ReadonlyMap<string, ResolvedSeriesDisplay>;
  onReset: () => void;
}) {
  return (
    <>
      {series.map((s) => {
        const resolved = resolvedDisplayById.get(s.id);
        const effectiveMode = resolved?.effectiveScaleMode ?? panelScaleMode;
        if (effectiveMode !== "focus") return null;
        const { bounds } = laneFocus(s);
        const inheritedFromPanel =
          resolved?.entry?.scaleMode === undefined &&
          panelScaleMode === "focus";
        return bounds ? (
          <div key={s.id}>
            <span className="text-xs">{seriesDisplayLabel(s)}</span>
            <PlotFocusBanner
              {...bounds}
              unit={s.unit}
              onReset={inheritedFromPanel ? onReset : undefined}
            />
          </div>
        ) : null;
      })}
    </>
  );
}
function PlotFocusBanner({
  min,
  max,
  aboveCount,
  belowCount,
  unit,
  onReset,
}: {
  min: number;
  max: number;
  aboveCount: number;
  belowCount: number;
  unit: PlotSeriesOut["unit"];
  onReset?: () => void;
}) {
  const counts = [
    aboveCount > 0 ? `${formatCount(aboveCount)} above` : null,
    belowCount > 0 ? `${formatCount(belowCount)} below` : null,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <output className="flex flex-wrap items-center justify-between gap-2 rounded-well border border-border bg-well/60 px-3 py-1.5 text-xs">
      <span className="text-muted-foreground">
        Focused Y range ({formatPlotValue(min, unit, true)}–
        {formatPlotValue(max, unit, true)}) ·{" "}
        <span className="font-mono text-foreground tabular-nums">{counts}</span>{" "}
        bounds
      </span>
      {onReset ? (
        <Button type="button" size="xs" variant="outline" onClick={onReset}>
          Return to full range
        </Button>
      ) : null}
    </output>
  );
}

function usePlotScaleAndTrendState({
  data,
  plotted,
  effectiveLayout,
  breakdownMode,
  primaryUnit,
  scaleMode,
  gapMode,
  trendline,
  seriesDisplay,
  readout,
  isolatedSeriesId,
}: {
  data: PlotQueryOutput;
  plotted: readonly PlotSeriesOut[];
  effectiveLayout: EffectivePlotLayout;
  breakdownMode: BreakdownDisplayMode;
  primaryUnit: PlotSeriesOut["unit"];
  scaleMode: PlotScaleMode;
  gapMode: PlotGapMode;
  trendline: PlotTrendlineMode;
  seriesDisplay?: SeriesDisplay;
  readout: PlotReadoutSource | null;
  isolatedSeriesId: string | null;
}) {
  const activeIsolatedSeriesId =
    isolatedSeriesId && plotted.some((s) => s.id === isolatedSeriesId)
      ? isolatedSeriesId
      : null;
  const canIsolateSeries =
    plotted.length > 1 &&
    (effectiveLayout === "overlay" ||
      effectiveLayout === "normalized" ||
      (effectiveLayout === "breakdown" && breakdownMode === "trends"));

  const primaryUnitSeries = useMemo(
    () => plotted.filter((s) => s.unit === primaryUnit),
    [plotted, primaryUnit],
  );
  const singleBarOverlay =
    effectiveLayout === "overlay" &&
    plotted.length === 1 &&
    plotted[0]!.aggregation === "sum" &&
    plotted[0]!.additive;
  const scaleAllowed =
    effectiveLayout === "overlay" || effectiveLayout === "lanes";
  const resolvedDisplayById = useMemo(() => {
    const sharedOverlayAxis =
      effectiveLayout === "overlay" && plotted.length > 1;
    const map = new Map<string, ResolvedSeriesDisplay>();
    for (const s of plotted) {
      const useBar =
        effectiveLayout === "overlay"
          ? plotted.length === 1 && isBarSeriesForPlot(s)
          : isBarSeriesForPlot(s);
      map.set(
        s.id,
        resolveSeriesDisplay({
          series: s,
          display: seriesDisplay,
          panel: {
            trendline,
            gapMode,
            scaleMode,
            compareMode: data.compare,
          },
          layout: effectiveLayout,
          useBar,
          sharedOverlayAxis,
        }),
      );
    }
    return map;
  }, [
    data.compare,
    effectiveLayout,
    gapMode,
    plotted,
    scaleMode,
    seriesDisplay,
    trendline,
  ]);

  const effectiveOverlayScaleMode: PlotScaleMode =
    effectiveLayout === "overlay" && plotted.length === 1
      ? (resolvedDisplayById.get(plotted[0]!.id)?.effectiveScaleMode ??
        scaleMode)
      : scaleMode;

  const resolvedScale = useMemo(
    () =>
      resolveYAxisScale({
        mode: scaleAllowed ? effectiveOverlayScaleMode : "auto",
        unit: primaryUnit,
        seriesList: primaryUnitSeries,
        barsPresent: singleBarOverlay,
      }),
    [
      effectiveOverlayScaleMode,
      primaryUnit,
      primaryUnitSeries,
      scaleAllowed,
      singleBarOverlay,
    ],
  );
  const logEligibility = useMemo(
    () =>
      resolveLogScaleEligibility(primaryUnitSeries.flatMap((s) => s.values)),
    [primaryUnitSeries],
  );
  const focusEligibility = useMemo(
    () =>
      effectiveLayout === "lanes"
        ? (plotted.map(laneFocus).find((entry) => entry.eligible) ?? {
            eligible: false,
            bounds: null,
            reason:
              "Focus needs a line with at least five readings and a clear outlier",
          })
        : resolveFocusBounds(primaryUnitSeries, {
            barsPresent: singleBarOverlay,
          }),
    [primaryUnitSeries, singleBarOverlay, effectiveLayout, plotted],
  );
  const hasGapBridgeCandidates = useMemo(
    () =>
      scaleAllowed &&
      plotted.some((s) => {
        const useBar =
          effectiveLayout === "overlay"
            ? singleBarOverlay
            : isBarSeriesForPlot(s);
        return (
          isGapBridgeEligible(s, useBar) &&
          findInternalGaps(s.values).length > 0
        );
      }),
    [effectiveLayout, plotted, scaleAllowed, singleBarOverlay],
  );
  const anyGapBridgeActive = useMemo(
    () =>
      scaleAllowed &&
      plotted.some((s) => {
        const effectiveGap = resolvedDisplayById.get(s.id)?.gapMode ?? gapMode;
        const useBar =
          effectiveLayout === "overlay"
            ? singleBarOverlay
            : isBarSeriesForPlot(s);
        if (effectiveGap === "open" || !isGapBridgeEligible(s, useBar)) {
          return false;
        }
        return effectiveGap === "bridge_single"
          ? findSingleInternalGaps(s.values).length > 0
          : findInternalGaps(s.values).length > 0;
      }),
    [
      effectiveLayout,
      gapMode,
      plotted,
      resolvedDisplayById,
      scaleAllowed,
      singleBarOverlay,
    ],
  );
  const primaryTrend = useMemo<BuiltTrendlineSeries | null>(() => {
    const series = readout?.series;
    if (!series) return null;
    const effectiveMode =
      resolvedDisplayById.get(series.id)?.trendline ?? trendline;
    if (effectiveMode === "none") return null;
    const mode: PlotTrendlineMode =
      effectiveMode === "rolling" && isModeledTrendMetric(series.metric)
        ? "none"
        : effectiveMode;
    return buildTrendlineSeries(series.values, mode, data.granularity);
  }, [data.granularity, readout, resolvedDisplayById, trendline]);

  const seriesDisplayNotice = useMemo<string | null>(() => {
    const items: string[] = [];
    for (const s of plotted) {
      const resolved = resolvedDisplayById.get(s.id);
      if (!resolved || resolved.notices.length === 0) continue;
      for (const notice of resolved.notices) {
        const text =
          plotted.length > 1 ? `${seriesDisplayLabel(s)}: ${notice}` : notice;
        if (!items.includes(text)) items.push(text);
      }
    }
    return items.length > 0 ? items.join(" · ") : null;
  }, [plotted, resolvedDisplayById]);

  const anyLaneFocusActive = useMemo(
    () =>
      effectiveLayout === "lanes" &&
      plotted.some(
        (s) =>
          (resolvedDisplayById.get(s.id)?.effectiveScaleMode ?? scaleMode) ===
          "focus",
      ),
    [effectiveLayout, plotted, resolvedDisplayById, scaleMode],
  );

  const readoutTrendline = readout?.series
    ? (resolvedDisplayById.get(readout.series.id)?.trendline ?? trendline)
    : trendline;
  const readoutShowCompare = readout?.series
    ? resolvedDisplayById.get(readout.series.id)?.showCompare !== false
    : true;
  const combinedScaleNote =
    [resolvedScale.fallbackReason, seriesDisplayNotice]
      .filter((note): note is string => Boolean(note))
      .join(" · ") || null;

  return {
    activeIsolatedSeriesId,
    canIsolateSeries,
    singleBarOverlay,
    scaleAllowed,
    resolvedDisplayById,
    resolvedScale,
    logEligibility,
    focusEligibility,
    hasGapBridgeCandidates,
    anyGapBridgeActive,
    primaryTrend,
    readoutTrendline,
    readoutShowCompare,
    combinedScaleNote,
    anyLaneFocusActive,
  };
}

function primaryPlotUnit(
  plotted: PlotQueryOutput["series"],
  all: PlotQueryOutput["series"],
) {
  return plotted[0]?.unit ?? all[0]?.unit ?? "count";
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
  showBreakdownModePicker = true,
  trendline: controlledTrendline,
  defaultTrendline = "none",
  onTrendlineChange,
  showTrendlineToggle,
  showNetLine = false,
  hideRemainder = false,
  negativeKeys,
  averageLine = null,
  yAxisInterval,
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
  scaleMode: controlledScaleMode,
  defaultScaleMode = "auto",
  onScaleModeChange,
  gapMode: controlledGapMode,
  defaultGapMode = DEFAULT_PLOT_GAP_MODE,
  onGapModeChange,
  showFloatingTooltip = false,
  relationship,
  onRelationshipChange,
  relationshipContext,
  onInspectPair,
  highlight = null,
  highlightPanelId,
  seriesDisplay,
  sharedYExtent = null,
}: PlotCanvasProps & { periods: readonly string[] }) {
  const tokens = useChartTokens();
  const [internalBreakdownMode, setInternalBreakdownMode] =
    useState<BreakdownDisplayMode>("amount");
  const [internalTrendline, setInternalTrendline] =
    useState<PlotTrendlineMode>(defaultTrendline);
  const [internalScaleMode, setInternalScaleMode] =
    useState<PlotScaleMode>(defaultScaleMode);
  const [internalGapMode, setInternalGapMode] =
    useState<PlotGapMode>(defaultGapMode);
  const [isolatedSeriesId, setIsolatedSeriesId] = useState<string | null>(null);
  const [showPivotTable, setShowPivotTable] = useState(false);
  const selection = useSeriesCursor((period) => periods.includes(period));

  const requestedBreakdownMode =
    controlledBreakdownMode ?? internalBreakdownMode;
  const setBreakdownMode = onBreakdownModeChange ?? setInternalBreakdownMode;
  const trendline = controlledTrendline ?? internalTrendline;
  const setTrendline = onTrendlineChange ?? setInternalTrendline;
  const scaleMode = controlledScaleMode ?? internalScaleMode;
  const setScaleMode = onScaleModeChange ?? setInternalScaleMode;
  const gapMode = controlledGapMode ?? internalGapMode;
  const setGapMode = onGapModeChange ?? setInternalGapMode;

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

  const effectiveLayout = resolveEffectiveLayout(
    layout,
    plotted,
    negativeKeySet,
  );
  const timeAxis = effectiveLayout !== "donut" && effectiveLayout !== "scatter";
  const shareAllowed = canUseShareLayout(plotted, negativeKeySet);
  const breakdownMode: BreakdownDisplayMode =
    requestedBreakdownMode === "percent" && !shareAllowed
      ? "amount"
      : requestedBreakdownMode;
  const primaryUnit = primaryPlotUnit(plotted, data.series);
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
  const highlightResolution = useMemo(
    () =>
      resolvePlotHighlight({
        highlight,
        panelId: highlightPanelId,
        requests: relationshipContext?.requests,
        data,
        plotted,
        layout: effectiveLayout,
        breakdownMode,
        negativeKeys: negativeKeySet,
        isBarSeries: isBarSeriesForPlot,
      }),
    [
      breakdownMode,
      data,
      effectiveLayout,
      highlight,
      highlightPanelId,
      relationshipContext,
      negativeKeySet,
      plotted,
    ],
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
  const donut = summarizeDonut(effectiveLayout, plotted, negativeKeySet);
  const {
    activeIsolatedSeriesId,
    canIsolateSeries,
    singleBarOverlay,
    scaleAllowed,
    resolvedDisplayById,
    resolvedScale,
    logEligibility,
    focusEligibility,
    hasGapBridgeCandidates,
    anyGapBridgeActive,
    primaryTrend,
    readoutTrendline,
    readoutShowCompare,
    combinedScaleNote,
    anyLaneFocusActive,
  } = usePlotScaleAndTrendState({
    data,
    plotted,
    effectiveLayout,
    breakdownMode,
    primaryUnit,
    scaleMode,
    gapMode,
    trendline,
    seriesDisplay,
    readout,
    isolatedSeriesId,
  });

  const { select, drillSeries, canSelect, canDrillAny, interactive } =
    createPlotSelectionHandlers({
      data,
      onSeriesClick,
      onInspect,
      onBucketClick,
    });

  const summaryRows = buildPlotSummaryRows({
    series: plotted,
    styles,
    singleUnit,
    onSelect: interactive ? (s) => select(s, null) : undefined,
  });

  const mainOption = useMemo<EChartsCoreOption | null>(() => {
    if (effectiveLayout === "lanes" || effectiveLayout === "scatter") {
      return null;
    }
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
      compareTotal,
      netTotal,
      importHorizonDate,
      bandPairs,
      scaleMode,
      gapMode,
      showFloatingTooltip,
      isolatedSeriesId: activeIsolatedSeriesId,
      seriesDisplay,
      sharedYExtent,
    });
  }, [
    activeIsolatedSeriesId,
    averageLine,
    bandPairs,
    breakdownMode,
    compareTotal,
    data,
    effectiveLayout,
    gapMode,
    importHorizonDate,
    negativeKeySet,
    netTotal,
    plotted,
    primaryUnit,
    scaleMode,
    seriesById,
    seriesDisplay,
    sharedYExtent,
    showFloatingTooltip,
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
      scaleMode,
      gapMode,
      seriesDisplay,
      showFloatingTooltip,
      importHorizonDate,
      sharedYExtent,
    });
  }, [
    data,
    effectiveLayout,
    gapMode,
    importHorizonDate,
    plotted,
    scaleMode,
    seriesDisplay,
    sharedYExtent,
    showFloatingTooltip,
    styles,
    tokens,
    trendline,
  ]);

  const overlayLegend = useMemo(
    () =>
      effectiveLayout === "overlay"
        ? resolveOverlayLegendState({
            data,
            plotted,
            trendline,
            scaleMode,
            gapMode,
            seriesDisplay,
            bandPairs,
          })
        : {
            hasCompare: false,
            trendlines: [] as readonly ("rolling" | "linear")[],
          },
    [
      bandPairs,
      data,
      effectiveLayout,
      gapMode,
      plotted,
      scaleMode,
      seriesDisplay,
      trendline,
    ],
  );

  const handleMainClick = (event: EChartClickEvent) => {
    const hit = resolvePlotClick(event, effectiveLayout, seriesById);
    if (
      timeAxis &&
      typeof event.dataIndex === "number" &&
      !commitTimeBucketTap({
        at: event.dataIndex,
        periods,
        selection,
        series: hit?.kind === "series" ? hit.series : null,
        hasSeriesClick: Boolean(onSeriesClick),
        highlightResolution,
      })
    ) {
      return;
    }
    if (hit) select(hit.series, hit.bucketIndex);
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
      scaleControls={
        scaleAllowed
          ? {
              mode: scaleMode,
              onChange: setScaleMode,
              logDisabledReason: singleBarOverlay
                ? "Log scale is unavailable on bar charts"
                : logEligibility.reason,
              focusDisabledReason: focusEligibility.reason,
            }
          : undefined
      }
      gapControl={
        hasGapBridgeCandidates
          ? {
              mode: gapMode,
              onChange: setGapMode,
            }
          : undefined
      }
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
      <>
        {anyLaneFocusActive && (
          <LaneFocusNotices
            series={plotted}
            panelScaleMode={scaleMode}
            resolvedDisplayById={resolvedDisplayById}
            onReset={() => setScaleMode("auto")}
          />
        )}
        <PlotLanesView
          data={data}
          periods={periods}
          plotted={plotted}
          styles={styles}
          laneOptions={laneOptions}
          panelScaleMode={scaleMode}
          resolvedDisplayById={resolvedDisplayById}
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
          highlightResolution={highlightResolution}
          hasSeriesClick={Boolean(onSeriesClick)}
          onBrush={brush}
          onSelect={interactive ? select : undefined}
          onDrillSeries={canDrillAny ? drillSeries : undefined}
          onBucketClick={onBucketClick}
        />
        {footer ? <div className="pt-1">{footer}</div> : null}
      </>
    );
  }

  const total = resolveCardTotal(rollup, plotted, singleUnit, negativeKeySet);
  const focusBanner =
    effectiveLayout === "overlay" &&
    resolvedScale.effectiveMode === "focus" &&
    resolvedScale.focusInfo ? (
      <PlotFocusBanner
        min={resolvedScale.focusInfo.min}
        max={resolvedScale.focusInfo.max}
        aboveCount={resolvedScale.focusInfo.aboveCount}
        belowCount={resolvedScale.focusInfo.belowCount}
        unit={primaryUnit}
        onReset={scaleMode === "focus" ? () => setScaleMode("auto") : undefined}
      />
    ) : null;

  return (
    <PlotSingleCanvasCard
      data={data}
      periods={periods}
      plotted={plotted}
      styles={styles}
      tokens={tokens}
      layout={layout}
      effectiveLayout={effectiveLayout}
      breakdownMode={breakdownMode}
      onBreakdownModeChange={setBreakdownMode}
      showBreakdownModePicker={showBreakdownModePicker}
      negativeKeySet={negativeKeySet}
      shareAllowed={shareAllowed}
      hideRemainder={hideRemainder}
      primaryUnit={primaryUnit}
      singleUnit={singleUnit}
      total={total}
      rollingLabel={rollingLabel}
      trendlineControl={trendlineControl}
      headerControls={headerControls}
      overflowMenu={overflowMenu}
      summaryRows={summaryRows}
      title={title}
      subtitle={subtitle}
      footer={footer}
      footnote={footnote}
      showPivotTable={showPivotTable}
      mainOption={mainOption}
      readout={readout}
      readoutShowCompare={readoutShowCompare}
      primaryTrend={primaryTrend}
      timeAxis={timeAxis}
      height={height}
      interactive={interactive}
      selection={selection}
      sideBreakdown={sideBreakdown}
      importHorizonDate={importHorizonDate}
      deltaPolarity={deltaPolarity}
      netTotal={netTotal}
      compareTotal={compareTotal}
      overlayLegend={overlayLegend}
      indexBaseNote={formatIndexBaseNote(
        effectiveLayout,
        plotted,
        data.buckets,
      )}
      trendNote={formatLinearTrendNote(
        readoutTrendline,
        primaryTrend,
        readout?.series,
        data.granularity,
      )}
      gapBridgeNote={formatGapBridgeNote(anyGapBridgeActive, gapMode)}
      scaleNote={combinedScaleNote}
      focusBanner={focusBanner}
      canIsolateSeries={canIsolateSeries}
      isolatedSeriesId={activeIsolatedSeriesId}
      onIsolateSeries={setIsolatedSeriesId}
      relationship={relationship}
      onRelationshipChange={onRelationshipChange}
      relationshipContext={relationshipContext}
      onInspectPair={onInspectPair}
      highlightResolution={highlightResolution}
      onClick={handleMainClick}
      onBrush={brush}
      canSelect={canSelect}
      select={select}
      hasSeriesClick={Boolean(onSeriesClick)}
      onBucketClick={onBucketClick}
      onDrillSeries={canDrillAny ? drillSeries : undefined}
      onDrill={
        canDrillAny && readout?.series && canInspectPlotSeries(readout.series)
          ? (at) => drillSeries(readout.series!, at)
          : undefined
      }
    />
  );
}

function PlotSingleCanvasCard({
  data,
  periods,
  plotted,
  styles,
  tokens,
  layout,
  effectiveLayout,
  breakdownMode,
  onBreakdownModeChange,
  showBreakdownModePicker,
  negativeKeySet,
  shareAllowed,
  hideRemainder,
  primaryUnit,
  singleUnit,
  total,
  rollingLabel,
  trendlineControl,
  headerControls,
  overflowMenu,
  summaryRows,
  title,
  subtitle,
  footer,
  footnote,
  showPivotTable,
  mainOption,
  readout,
  readoutShowCompare,
  primaryTrend,
  timeAxis,
  height,
  interactive,
  selection,
  sideBreakdown,
  importHorizonDate,
  deltaPolarity,
  netTotal,
  compareTotal,
  overlayLegend,
  indexBaseNote,
  trendNote,
  gapBridgeNote,
  scaleNote,
  focusBanner,
  canIsolateSeries,
  isolatedSeriesId,
  onIsolateSeries,
  relationship,
  onRelationshipChange,
  relationshipContext,
  onInspectPair,
  highlightResolution,
  onClick,
  onBrush,
  canSelect,
  select,
  hasSeriesClick,
  onBucketClick,
  onDrillSeries,
  onDrill,
}: {
  data: PlotQueryOutput;
  periods: readonly string[];
  plotted: readonly PlotSeriesOut[];
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  tokens: ReturnType<typeof useChartTokens>;
  layout: PlotLayoutMode;
  effectiveLayout: EffectivePlotLayout;
  breakdownMode: BreakdownDisplayMode;
  onBreakdownModeChange: (mode: BreakdownDisplayMode) => void;
  showBreakdownModePicker: boolean;
  negativeKeySet: ReadonlySet<string>;
  shareAllowed: boolean;
  hideRemainder: boolean;
  primaryUnit: PlotSeriesOut["unit"];
  singleUnit: boolean;
  total: number | null;
  rollingLabel: string;
  trendlineControl: ReactNode;
  headerControls?: ReactNode;
  overflowMenu: ReactNode;
  summaryRows: ReturnType<typeof buildPlotSummaryRows>;
  title?: string;
  subtitle?: string;
  footer?: ReactNode;
  footnote?: ReactNode;
  showPivotTable: boolean;
  mainOption: EChartsCoreOption | null;
  readout: PlotReadoutSource | null;
  readoutShowCompare: boolean;
  primaryTrend: BuiltTrendlineSeries | null;
  timeAxis: boolean;
  height: number;
  interactive: boolean;
  selection: SeriesCursor;
  sideBreakdown: boolean;
  importHorizonDate?: string | null;
  deltaPolarity?: PlotDeltaPolarity;
  netTotal: readonly (number | null)[] | null;
  compareTotal: readonly (number | null)[] | null;
  overlayLegend: {
    hasCompare: boolean;
    trendlines: readonly ("rolling" | "linear")[];
  };
  indexBaseNote: string | null;
  trendNote: string | null;
  gapBridgeNote: string | null;
  scaleNote: string | null;
  focusBanner: ReactNode;
  canIsolateSeries: boolean;
  isolatedSeriesId: string | null;
  onIsolateSeries: (id: string | null) => void;
  relationship?: PlotRelationshipState;
  onRelationshipChange?: (next: PlotRelationshipState) => void;
  relationshipContext?: PlotRelationshipContext;
  onInspectPair?: (target: PlotRelationshipPairInspection) => void;
  highlightResolution: PlotHighlightResolution;
  onClick: (event: EChartClickEvent) => void;
  onBrush?: (start: number, end: number) => void;
  canSelect: (s: PlotSeriesOut) => boolean;
  select: (s: PlotSeriesOut, i: number | null) => void;
  hasSeriesClick: boolean;
  onBucketClick?: (bucketIndex: number, bucket: PlotBucket) => void;
  onDrillSeries?: (s: PlotSeriesOut, i: number | null) => void;
  onDrill?: (index: number) => void;
}) {
  const shareReason = shareAllowed
    ? null
    : shareLayoutUnavailableReason(plotted, negativeKeySet);
  const namedCount = plotted.filter((s) => s.role === "named").length;
  const controls = (
    <Row gap="xs" align="center" className="flex-nowrap">
      {showBreakdownModePicker && effectiveLayout === "breakdown" ? (
        <BreakdownModePicker
          value={breakdownMode}
          onChange={onBreakdownModeChange}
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

  const legend =
    effectiveLayout === "scatter" ? undefined : (
      <PlotLegend
        series={plotted}
        styles={styles}
        layout={effectiveLayout}
        breakdownMode={breakdownMode}
        rollingLabel={rollingLabel}
        showNetTotal={netTotal !== null}
        showCompareTotal={compareTotal !== null}
        compareMode={data.compare}
        showOverlayCompare={overlayLegend.hasCompare}
        overlayTrendlines={overlayLegend.trendlines}
        partialBucket={data.buckets.find((b) => b.isPartial) ?? null}
        dateTo={data.dateTo}
        layoutNote={layoutSwapNote(
          layout,
          effectiveLayout,
          plotted,
          negativeKeySet,
        )}
        indexBaseNote={indexBaseNote}
        gapBridgeNote={gapBridgeNote}
        trendNote={trendNote}
        scaleNote={scaleNote}
        footnote={footnote}
        isolatedSeriesId={canIsolateSeries ? isolatedSeriesId : null}
        onIsolateSeries={canIsolateSeries ? onIsolateSeries : undefined}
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
      ) : effectiveLayout === "scatter" ? (
        <PlotRelationshipView
          data={data}
          plotted={plotted}
          tokens={tokens}
          styles={styles}
          height={height}
          value={relationship}
          onChange={onRelationshipChange}
          context={relationshipContext}
          onInspectPair={onInspectPair}
          onInspectSeries={
            onDrillSeries
              ? (s, bucketIndex) => onDrillSeries(s, bucketIndex)
              : interactive
                ? (s, bucketIndex) => select(s, bucketIndex)
                : undefined
          }
        />
      ) : mainOption ? (
        <Stack gap="xs">
          {focusBanner}
          <PlotMainChart
            data={data}
            periods={periods}
            plotted={plotted}
            styles={styles}
            option={mainOption}
            readout={readout}
            readoutShowCompare={readoutShowCompare}
            primaryTrend={primaryTrend}
            timeAxis={timeAxis}
            height={height}
            title={title}
            interactive={interactive}
            selection={selection}
            sideBreakdown={sideBreakdown}
            importHorizonDate={importHorizonDate}
            deltaPolarity={deltaPolarity}
            highlightResolution={highlightResolution}
            onClick={onClick}
            onBrush={onBrush}
            canSelect={canSelect}
            select={select}
            hasSeriesClick={hasSeriesClick}
            onBucketClick={onBucketClick}
            onDrillSeries={onDrillSeries}
            onDrill={onDrill}
          />
        </Stack>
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
  readoutShowCompare,
  primaryTrend,
  timeAxis,
  height,
  title,
  interactive,
  selection,
  sideBreakdown,
  importHorizonDate,
  deltaPolarity,
  highlightResolution,
  onClick,
  onBrush,
  canSelect,
  select,
  hasSeriesClick,
  onBucketClick,
  onDrillSeries,
  onDrill,
}: {
  data: PlotQueryOutput;
  periods: readonly string[];
  plotted: readonly PlotSeriesOut[];
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  option: EChartsCoreOption;
  readout: PlotReadoutSource | null;
  readoutShowCompare: boolean;
  primaryTrend: BuiltTrendlineSeries | null;
  timeAxis: boolean;
  height: number;
  title?: string;
  interactive: boolean;
  selection: SeriesCursor;
  sideBreakdown: boolean;
  importHorizonDate?: string | null;
  deltaPolarity?: PlotDeltaPolarity;
  highlightResolution: PlotHighlightResolution;
  onClick: (event: EChartClickEvent) => void;
  onBrush?: (start: number, end: number) => void;
  canSelect: (s: PlotSeriesOut) => boolean;
  select: (s: PlotSeriesOut, i: number | null) => void;
  hasSeriesClick: boolean;
  onBucketClick?: (bucketIndex: number, bucket: PlotBucket) => void;
  onDrillSeries?: (s: PlotSeriesOut, i: number | null) => void;
  onDrill?: (index: number) => void;
}) {
  const handlers = useBucketHandlers(periods, selection);
  const cursorAt = cursorIndex(selection, periods);
  const locked = cursorAt >= 0 && (selection.cursor?.locked ?? false);
  const keyboardTargetSeries =
    highlightResolution.matches.length === 1 &&
    highlightResolution.matches[0]!.seriesMatched
      ? highlightResolution.matches[0]!.series
      : (readout?.series ?? (plotted.length === 1 ? plotted[0]! : null));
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
      onKeyDownCapture={(event) => {
        if (event.key !== "Enter") return;
        if (
          event.target instanceof HTMLButtonElement ||
          event.target instanceof HTMLAnchorElement
        ) {
          return;
        }
        const targetIndex = cursorAt >= 0 ? cursorAt : periods.length - 1;
        const period = periods[targetIndex];
        if (period === undefined) return;

        // Enter on an already-locked bucket opens its records when inspectable.
        if (locked && cursorAt >= 0) {
          if (
            keyboardTargetSeries &&
            canInspectPlotSeries(keyboardTargetSeries) &&
            onDrillSeries
          ) {
            event.preventDefault();
            event.stopPropagation();
            onDrillSeries(keyboardTargetSeries, cursorAt);
            return;
          }
          if (onDrill) {
            event.preventDefault();
            event.stopPropagation();
            onDrill(cursorAt);
          }
          return;
        }

        // First Enter on a highlight-first chart locks the bucket and highlights it.
        if (hasSeriesClick && keyboardTargetSeries) {
          event.preventDefault();
          event.stopPropagation();
          selection.lock(period);
          select(keyboardTargetSeries, targetIndex);
          return;
        }
        if (onBucketClick) {
          const bucket = data.buckets[targetIndex];
          if (bucket) onBucketClick(targetIndex, bucket);
        }
      }}
    >
      {highlightResolution.summary ? (
        <output aria-live="polite" className="sr-only">
          {highlightResolution.summary}
        </output>
      ) : null}
      {timeAxis ? (
        <ScrubRange
          periods={periods}
          selection={selection}
          label={(title ?? "Chart") + " period"}
          valueText={
            highlightResolution.summary
              ? `${bucketValueText(
                  data,
                  readout,
                  primaryTrend,
                  cursorAt < 0 ? periods.length - 1 : cursorAt,
                  locked,
                  readoutShowCompare,
                )} · ${highlightResolution.summary}`
              : bucketValueText(
                  data,
                  readout,
                  primaryTrend,
                  cursorAt < 0 ? periods.length - 1 : cursorAt,
                  locked,
                  readoutShowCompare,
                )
          }
        />
      ) : null}
      <EChart
        option={option}
        ariaLabel={title ?? "Chart"}
        ariaDescription={highlightResolution.summary ?? undefined}
        highlightTargets={
          highlightResolution.hasMatch ? highlightResolution.targets : null
        }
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
        primaryTrend={primaryTrend}
        showCompare={readoutShowCompare}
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
          highlightedSeriesIds={highlightResolution.matchedSeriesIds}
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
  highlightedSeriesIds,
  canSelect,
  select,
  children,
}: {
  data: PlotQueryOutput;
  plotted: readonly PlotSeriesOut[];
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  index: number;
  highlightedSeriesIds: ReadonlySet<string>;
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
              const isHighlighted = highlightedSeriesIds.has(s.id);
              return (
                <li
                  key={s.id}
                  data-highlighted={isHighlighted ? "true" : undefined}
                  className={
                    "flex min-h-7 items-center justify-between gap-2 border-b border-border/60" +
                    (isHighlighted ? " -mx-1 rounded-xs bg-accent/40 px-1" : "")
                  }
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
  trendLabel,
  bridgedGaps,
}: {
  s: PlotSeriesOut;
  style: PlotSeriesStyle | undefined;
  trendLabel?: string | null;
  bridgedGaps?: boolean;
}) {
  const MetricIcon = !s.breakdownKey ? PLOT_METRIC_ICONS[s.metric] : null;
  const color = style?.color ?? "var(--muted-foreground)";
  return (
    <Row gap="xs" align="center" className="flex-wrap">
      <ChartSwatch color={color} pattern={style?.pattern ?? undefined} />
      {MetricIcon ? (
        <MetricIcon
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden
        />
      ) : null}
      <span className="text-sm font-medium text-foreground-strong">
        {seriesDisplayLabel(s)}
      </span>
      {trendLabel ? (
        <span
          aria-hidden="true"
          className="ml-1 inline-flex items-center gap-2 text-2xs text-muted-foreground"
        >
          <span className="inline-flex items-center gap-1">
            <span
              className="inline-block h-[1.5px] w-2.5 rounded-full opacity-40"
              style={{ backgroundColor: color }}
            />
            raw
          </span>
          {bridgedGaps ? (
            <span className="inline-flex items-center gap-1">
              <span
                className="inline-block w-3 border-t-[1.5px] border-dashed opacity-55"
                style={{ borderColor: color }}
              />
              approx
            </span>
          ) : null}
          <span className="inline-flex items-center gap-1">
            <span
              className="inline-block h-[2.5px] w-3 rounded-full"
              style={{ backgroundColor: color }}
            />
            {trendLabel}
          </span>
        </span>
      ) : (
        <span className="text-xs text-muted-foreground">{s.aggregation}</span>
      )}
    </Row>
  );
}

/** A lane header's figure: the window total idle, the cursor bucket active. */
function LaneFigure({
  data,
  s,
  index,
  polarity,
  showCompare = true,
  trend = null,
}: {
  data: PlotQueryOutput;
  s: PlotSeriesOut;
  index: number;
  polarity?: PlotDeltaPolarity;
  showCompare?: boolean;
  trend?: BuiltTrendlineSeries | null;
}) {
  const bucket = index >= 0 ? data.buckets[index] : undefined;
  if (!bucket) {
    const delta = showCompare
      ? formatPlotDelta(s.total, s.compareTotal, s.unit)
      : null;
    return (
      <Row gap="xs" align="baseline">
        <span className="font-mono text-sm font-medium text-foreground-strong tabular-nums">
          {formatPlotValue(s.total, s.unit)}
        </span>
        {delta ? (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {delta.text}
            {delta.pctText ? ` (${delta.pctText})` : ""}
            <SeriesCompareNote series={[s]} />
          </span>
        ) : null}
      </Row>
    );
  }
  const value = s.values[index] ?? null;
  const prior = priorBucketValue(s.values, index);
  const delta = prior ? formatPlotDelta(value, prior.value, s.unit) : null;
  const priorLabel =
    prior && index - prior.index > 1
      ? data.buckets[prior.index]?.label
      : undefined;
  const deltaLabel = delta
    ? priorLabel
      ? `${delta.text} vs ${priorLabel}`
      : delta.text
    : null;
  const tone = deltaTone(delta?.direction, polarity);
  const trendVal = trend ? (trend.values[index] ?? null) : null;
  const isolated = value != null && isLonePoint(s.values, index);
  const meta = readSeriesBucketMeta(s, index);
  const sampleBadge =
    value != null && s.aggregation === "avg" && meta.sampleCount !== null
      ? formatSeriesSampleCount(s, meta.sampleCount)
      : null;
  return (
    <Row gap="xs" align="baseline" className="flex-wrap justify-end">
      <span className="font-mono text-xs text-muted-foreground tabular-nums">
        {bucket.label}
        {bucket.isPartial ? " · partial" : ""}
      </span>
      <span className="font-mono text-sm font-medium text-foreground-strong tabular-nums">
        {value == null ? "No data" : formatPlotValue(value, s.unit)}
      </span>
      {trend && trendVal !== null ? (
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {trend.label} {formatPlotValue(trendVal, s.unit, true)}
        </span>
      ) : trend && isolated ? (
        <span className="font-mono text-xs text-muted-foreground">
          isolated
        </span>
      ) : null}
      {deltaLabel ? (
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
          {deltaLabel}
        </span>
      ) : null}
      {sampleBadge ? (
        <span className="rounded-chip border border-border bg-well px-1.5 py-0.5 font-mono text-2xs leading-none text-muted-foreground tabular-nums">
          {sampleBadge}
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
  panelScaleMode,
  resolvedDisplayById,
  title,
  subtitle,
  controls,
  showPivotTable,
  selection,
  polarity,
  highlightResolution,
  hasSeriesClick,
  onBrush,
  onSelect,
  onDrillSeries,
  onBucketClick,
}: {
  data: PlotQueryOutput;
  periods: readonly string[];
  plotted: readonly PlotSeriesOut[];
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  laneOptions: readonly EChartsCoreOption[];
  panelScaleMode: PlotScaleMode;
  resolvedDisplayById: ReadonlyMap<string, ResolvedSeriesDisplay>;
  title?: string;
  subtitle?: string;
  controls: ReactNode;
  showPivotTable: boolean;
  selection: SeriesCursor;
  polarity?: PlotDeltaPolarity;
  highlightResolution: PlotHighlightResolution;
  hasSeriesClick: boolean;
  onBrush?: (start: number, end: number) => void;
  onSelect?: (series: PlotSeriesOut, bucketIndex: number | null) => void;
  onDrillSeries?: (series: PlotSeriesOut, bucketIndex: number | null) => void;
  onBucketClick?: (bucketIndex: number, bucket: PlotBucket) => void;
}) {
  const lastNonEmptyIdx = lastNonEmptyLaneIndex(plotted);
  const handlers = useBucketHandlers(periods, selection);
  const index = cursorIndex(selection, periods);
  const locked = index >= 0 && (selection.cursor?.locked ?? false);
  const bucket = index >= 0 ? data.buckets[index] : undefined;
  const keyboardTargetSeries =
    highlightResolution.matches.length === 1 &&
    highlightResolution.matches[0]!.seriesMatched
      ? highlightResolution.matches[0]!.series
      : (plotted.find((s) => hasAnyFiniteValue([s])) ?? plotted[0] ?? null);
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
    (locked ? ", locked" : "") +
    (highlightResolution.summary ? ` · ${highlightResolution.summary}` : "");

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" className="flex-wrap gap-2">
        <div className="min-w-0 flex-1 basis-48">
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
        <div
          className="relative rounded-sm has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-ring"
          onKeyDownCapture={(event) => {
            if (event.key !== "Enter") return;
            if (
              event.target instanceof HTMLButtonElement ||
              event.target instanceof HTMLAnchorElement
            ) {
              return;
            }
            const targetIndex = index >= 0 ? index : periods.length - 1;
            const period = periods[targetIndex];
            if (period === undefined) return;

            if (locked && index >= 0) {
              if (
                keyboardTargetSeries &&
                canInspectPlotSeries(keyboardTargetSeries) &&
                onDrillSeries
              ) {
                event.preventDefault();
                event.stopPropagation();
                onDrillSeries(keyboardTargetSeries, index);
              }
              return;
            }

            if (hasSeriesClick && keyboardTargetSeries) {
              event.preventDefault();
              event.stopPropagation();
              selection.lock(period);
              onSelect?.(keyboardTargetSeries, targetIndex);
              return;
            }
            if (onBucketClick) {
              const targetBucket = data.buckets[targetIndex];
              if (targetBucket) onBucketClick(targetIndex, targetBucket);
            }
          }}
        >
          {highlightResolution.summary ? (
            <output aria-live="polite" className="sr-only">
              {highlightResolution.summary}
            </output>
          ) : null}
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
              const laneHighlight = resolveLaneHighlight({
                resolution: highlightResolution,
                series: s,
                data,
              });
              const useBar = isBarSeriesForPlot(s);
              const resolved = resolvedDisplayById.get(s.id);
              const laneTrendMode: PlotTrendlineMode =
                resolved?.trendline === "rolling" &&
                isModeledTrendMetric(s.metric)
                  ? "none"
                  : (resolved?.trendline ?? "none");
              const laneTrend =
                !useBar && laneTrendMode !== "none"
                  ? buildTrendlineSeries(
                      s.values,
                      laneTrendMode,
                      data.granularity,
                    )
                  : null;
              const laneGapMode = resolved?.gapMode ?? DEFAULT_PLOT_GAP_MODE;
              const laneBridgedGaps =
                laneGapMode !== "open" &&
                isGapBridgeEligible(s, useBar) &&
                (laneGapMode === "bridge_single"
                  ? findSingleInternalGaps(s.values).length > 0
                  : findInternalGaps(s.values).length > 0);
              const laneScaleFallback = resolveYAxisScale({
                mode: resolved?.effectiveScaleMode ?? panelScaleMode,
                unit: s.unit,
                seriesList: [s],
                barsPresent: useBar,
              }).fallbackReason;
              const laneNotices = [
                ...(resolved?.notices ?? []),
                ...(laneScaleFallback ? [laneScaleFallback] : []),
              ];
              return (
                <Panel
                  tone="default"
                  flush
                  key={s.id}
                  data-highlighted={laneHighlight.matched ? "true" : undefined}
                  className={
                    "px-4 py-3" +
                    (laneHighlight.matched ? " ring-1 ring-ring/50" : "")
                  }
                >
                  <Row
                    justify="between"
                    align="baseline"
                    className="mb-1 flex-wrap gap-x-2 gap-y-1"
                  >
                    <LaneHeading
                      s={s}
                      style={style}
                      trendLabel={laneTrend?.label ?? null}
                      bridgedGaps={laneBridgedGaps}
                    />
                    <span aria-hidden="true">
                      <LaneFigure
                        data={data}
                        s={s}
                        index={index}
                        polarity={polarity}
                        showCompare={resolved?.showCompare !== false}
                        trend={laneTrend}
                      />
                    </span>
                  </Row>
                  {laneNotices.length > 0 ? (
                    <output className="mb-1 block text-2xs text-muted-foreground">
                      {laneNotices.join(" · ")}
                    </output>
                  ) : null}
                  <div
                    style={{ height: idx === lastNonEmptyIdx ? 140 : 120 }}
                    onPointerLeave={selection.leave}
                  >
                    <EChart
                      option={laneOptions[idx]!}
                      ariaLabel={`${s.label} timeline lane`}
                      ariaDescription={laneHighlight.summary ?? undefined}
                      highlightTargets={
                        laneHighlight.matched ? laneHighlight.targets : null
                      }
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
                        if (
                          at !== null &&
                          !commitTimeBucketTap({
                            at,
                            periods,
                            selection,
                            series: s,
                            hasSeriesClick,
                            highlightResolution,
                          })
                        ) {
                          return;
                        }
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
