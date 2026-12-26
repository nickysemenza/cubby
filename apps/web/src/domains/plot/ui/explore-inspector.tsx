import type {
  PlotGranularity,
  PlotMetricDescriptor,
  PlotMetricDrillCapability,
  PlotMetricId,
  PlotPreset,
  PlotQueryOutput,
  PlotSeriesOut,
  PlotSeriesRequest,
} from "@cubby/schemas/plot";
import { cn } from "cn";
import { type ReactNode, useId, useMemo, useRef, useState } from "react";

import { resolvePlotSeriesStyle, useChartTokens } from "~/lib/chart-theme";
import { formatCount } from "~/lib/number-format";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { FilterIcon } from "~/ui/icons/filter.gen";
import { InfoIcon } from "~/ui/icons/info.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { ExploreInspectorView } from "./explore-search";
import {
  EXPLORE_AGGREGATION_LABELS,
  EXPLORE_DATE_BASIS_LABELS,
  EXPLORE_GRANULARITY_LABELS,
  evaluatePanelFilters,
  formatMetricMeta,
  metricDateBasis,
  panelDisplayTitle,
  type ExploreHighlight,
  type ExplorePanelState,
  type ExploreReportFilter,
  type HighlightFilterPreview,
} from "./explore-state";
import {
  buildPlotEvidenceSelection,
  PlotEvidenceSlice,
} from "./plot-evidence-inspector";
import { canInspectPlotSeries } from "./plot-evidence-inspector-model";
import {
  formatHumanDateRange,
  formatPlotDelta,
  formatPlotValue,
} from "./plot-format";
import { resolvePlotHighlight } from "./plot-highlight";
import {
  resolveEffectiveLayout,
  rollupForPlotted,
  splitRollupSeries,
} from "./plot-layout";
import { SeriesCompareNote, seriesDisplayLabel } from "./plot-legend";
import { readSeriesBucketMeta } from "./plot-readout";

export interface CrossPanelHighlightMatch {
  panelId: string;
  panelTitle: string;
  seriesLabel: string;
  valueText: string;
}

function sumFiniteValues(
  values: readonly (number | null | undefined)[],
): number | null {
  let sum: number | null = null;
  for (const val of values) {
    if (val === null || val === undefined || !Number.isFinite(val)) continue;
    sum = (sum ?? 0) + val;
  }
  return sum;
}

/**
 * Return true only when multiple matched series are provably disjoint sibling
 * breakdown slices from the exact same additive `sum` request. Never allow
 * summing across different requests (which may overlap in metric or filter scope)
 * or across ungrouped / mixed-depth series.
 */
function areDisjointAdditiveMatches(
  matches: readonly { series: PlotSeriesOut }[],
): boolean {
  if (matches.length < 2) return false;
  const first = matches[0]!.series;
  if (!first.additive || first.aggregation !== "sum") return false;

  const seenSliceKeys = new Set<string>();
  let expectedDimSig: string | null = null;

  for (const { series } of matches) {
    if (
      series.requestId !== first.requestId ||
      series.metric !== first.metric ||
      series.unit !== first.unit ||
      !series.additive ||
      series.aggregation !== "sum" ||
      series.role === "rollup"
    ) {
      return false;
    }

    let dimSig: string;
    let sliceKey: string;
    if (series.path && series.path.length > 0) {
      dimSig = series.path.map((step) => step.dimension).join("\0");
      sliceKey = series.path
        .map((step) => `${step.dimension}=${step.key}`)
        .join("\0");
    } else if (series.breakdownKey !== null) {
      dimSig = "__breakdown__";
      sliceKey = series.breakdownKey;
    } else {
      return false;
    }

    if (expectedDimSig === null) {
      expectedDimSig = dimSig;
    } else if (dimSig !== expectedDimSig) {
      return false;
    }

    if (seenSliceKeys.has(sliceKey)) return false;
    seenSliceKeys.add(sliceKey);
  }

  return true;
}

/**
 * Resolve exclusions strictly by `requestId` (`req.seriesKey ?? "s" + index`).
 * Prefers the request's rollup series when present; otherwise merges exclusions
 * across disjoint slices belonging to that exact request. Never falls back to
 * another request that happens to share the same metric.
 */
export function resolveRequestExclusions(
  series: readonly PlotSeriesOut[] | undefined,
  requestId: string,
): NonNullable<NonNullable<PlotSeriesOut["meta"]>["exclusions"]> {
  if (!series || series.length === 0) return [];
  const matching = series.filter((s) => s.requestId === requestId);
  if (matching.length === 0) return [];

  const rollup = matching.find((s) => s.role === "rollup");
  if (rollup) return rollup.meta?.exclusions ?? [];

  if (matching.length === 1) {
    return matching[0]!.meta?.exclusions ?? [];
  }

  const byReason = new Map<string, number>();
  for (const s of matching) {
    for (const ex of s.meta?.exclusions ?? []) {
      byReason.set(ex.reason, (byReason.get(ex.reason) ?? 0) + ex.count);
    }
  }
  return [...byReason.entries()].map(([reason, count]) => ({ reason, count }));
}

/**
 * Resolve compatible linked-panel observations for the active highlight using
 * `resolvePlotHighlight` so date-basis, bucket-span, dimension-path, scope, and
 * `Other` isolation rules stay identical to the charts.
 */
export function resolveInspectorCrossPanelMatches(opts: {
  highlight: ExploreHighlight | null;
  panels: readonly ExplorePanelState[];
  dataByPanelId: ReadonlyMap<string, PlotQueryOutput | undefined>;
  presets: readonly PlotPreset[];
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>;
  filters?: readonly ExploreReportFilter[];
  dateFrom?: string;
  dateTo?: string;
  effectiveSeriesByPanelId?: ReadonlyMap<string, readonly PlotSeriesRequest[]>;
}): CrossPanelHighlightMatch[] {
  const {
    highlight,
    panels,
    dataByPanelId,
    presets,
    metricById,
    filters,
    dateFrom,
    dateTo,
    effectiveSeriesByPanelId,
  } = opts;
  if (!highlight) return [];

  const results: CrossPanelHighlightMatch[] = [];
  for (const panel of panels) {
    if (panel.id === highlight.sourcePanelId) continue;
    const panelData = dataByPanelId.get(panel.id);
    if (!panelData) continue;

    const { plotted, rollups } = splitRollupSeries(panelData.series);
    if (plotted.length === 0) continue;

    const panelRequests =
      effectiveSeriesByPanelId?.get(panel.id) ??
      (filters && dateFrom && dateTo
        ? evaluatePanelFilters(panel, filters, dateFrom, dateTo, metricById)
            .effectiveSeries
        : undefined);

    const effectiveLayout = resolveEffectiveLayout(panel.layout, plotted);
    const resolution = resolvePlotHighlight({
      highlight,
      data: panelData,
      plotted,
      layout: effectiveLayout,
      breakdownMode: "amount",
      panelId: panel.id,
      requests: panelRequests,
    });
    if (!resolution.hasMatch || resolution.matches.length === 0) continue;

    const panelTitle = panelDisplayTitle(panel, presets, metricById);

    if (resolution.matches.length === 1) {
      const only = resolution.matches[0]!;
      const val =
        only.bucketIndex !== null
          ? (only.series.values[only.bucketIndex] ?? null)
          : only.series.total;
      results.push({
        panelId: panel.id,
        panelTitle,
        seriesLabel: seriesDisplayLabel(only.series),
        valueText: formatPlotValue(val, only.series.unit),
      });
      continue;
    }

    const allBucketOnly = resolution.matches.every((m) => !m.seriesMatched);
    if (allBucketOnly && resolution.matchedBucketIndex !== null) {
      const rollup = rollupForPlotted(plotted, rollups);
      if (rollup && metricDateBasis(rollup.metric) === highlight.dateBasis) {
        const val = rollup.values[resolution.matchedBucketIndex] ?? null;
        results.push({
          panelId: panel.id,
          panelTitle,
          seriesLabel: seriesDisplayLabel(rollup),
          valueText: formatPlotValue(val, rollup.unit),
        });
        continue;
      }
    }

    const firstUnit = resolution.matches[0]!.series.unit;
    const summable = areDisjointAdditiveMatches(resolution.matches);
    const allHaveBucket = resolution.matches.every(
      (m) => m.bucketIndex !== null,
    );
    const allWholeWindow = resolution.matches.every(
      (m) => m.bucketIndex === null,
    );

    if (summable && (allHaveBucket || allWholeWindow)) {
      const sum = sumFiniteValues(
        resolution.matches.map((m) =>
          m.bucketIndex !== null
            ? (m.series.values[m.bucketIndex] ?? null)
            : m.series.total,
        ),
      );
      results.push({
        panelId: panel.id,
        panelTitle,
        seriesLabel: `${resolution.matches.length} matching series`,
        valueText: formatPlotValue(sum, firstUnit),
      });
      continue;
    }

    const countLabel = `${resolution.matches.length} matching series`;
    results.push({
      panelId: panel.id,
      panelTitle,
      seriesLabel: countLabel,
      valueText: countLabel,
    });
  }

  return results;
}

/**
 * Format the sample count for the highlighted selection.
 * Uses indexed per-bucket `meta.sampleCounts` when a bucket is highlighted
 * (never synthesizing per-bucket counts from whole-window totals) and falls
 * back to whole-window counts only for whole-window highlights.
 */
export function resolveHighlightSampleText(
  highlight: Pick<ExploreHighlight, "series" | "bucketIndex">,
): string | null {
  const { series, bucketIndex } = highlight;
  if (bucketIndex !== null && bucketIndex !== undefined) {
    const bucketMeta = readSeriesBucketMeta(series, bucketIndex);
    if (bucketMeta.sampleCount === null) return null;
    const noun =
      bucketMeta.sampleCount === 1 ? series.countNoun[0] : series.countNoun[1];
    const sampleText = `${formatCount(bucketMeta.sampleCount)} ${noun}`;
    if (bucketMeta.eligibleCount !== null && bucketMeta.eligibleCount > 0) {
      return `${sampleText} of ${formatCount(bucketMeta.eligibleCount)}`;
    }
    return sampleText;
  }

  const wholeCount = series.meta?.sampleCount ?? series.count;
  if (wholeCount === null || wholeCount === undefined) return null;
  const noun = wholeCount === 1 ? series.countNoun[0] : series.countNoun[1];
  return `${formatCount(wholeCount)} ${noun}`;
}

function formatReportPreviewLine(title: string, reason: string): string {
  return reason.startsWith(title) ? reason : `${title}: ${reason}`;
}

function buildFilterPreviewDetailLines(opts: {
  filterPreview: HighlightFilterPreview;
  panels: readonly ExplorePanelState[];
  presets: readonly PlotPreset[];
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>;
}): string[] {
  const { filterPreview, panels, presets, metricById } = opts;
  if (!filterPreview.filter) return [];
  const reportPreview = filterPreview.reportPreview;
  const totalTargets = panels.length + (reportPreview ? 1 : 0);
  const lines: string[] = [];
  for (const panelPreview of filterPreview.panelPreviews ?? []) {
    if (
      panelPreview.status !== "partial" &&
      panelPreview.status !== "conflict"
    ) {
      continue;
    }
    const panel = panels.find((p) => p.id === panelPreview.panelId);
    const prefix =
      totalTargets > 1 && panel
        ? `${panelDisplayTitle(panel, presets, metricById)}: `
        : "";
    const seriesLabel = (seriesKey: string): string => {
      if (!panel) return seriesKey;
      const idx = panel.series.findIndex(
        (s, i) => (s.seriesKey ?? `s${i}`) === seriesKey,
      );
      const req = idx >= 0 ? panel.series[idx] : undefined;
      return req
        ? (metricById.get(req.metric)?.shortLabel ?? req.metric)
        : seriesKey;
    };
    for (const reason of panelPreview.conflictReasons) {
      lines.push(`${prefix}${reason}`);
    }
    if (
      panelPreview.conflictingSeriesKeys.length > 0 &&
      panelPreview.conflictReasons.length === 0
    ) {
      lines.push(
        `${prefix}Conflicts on: ${panelPreview.conflictingSeriesKeys.map(seriesLabel).join(", ")}.`,
      );
    }
    if (panelPreview.unaffectedSeriesKeys.length > 0) {
      lines.push(
        `${prefix}Partial — unaffected series: ${panelPreview.unaffectedSeriesKeys.map(seriesLabel).join(", ")}.`,
      );
    }
  }
  if (
    reportPreview &&
    (reportPreview.status === "conflict" ||
      reportPreview.status === "unaffected")
  ) {
    if (reportPreview.reasons.length > 0) {
      for (const reason of reportPreview.reasons) {
        lines.push(formatReportPreviewLine(reportPreview.title, reason));
      }
    } else if (reportPreview.status === "conflict") {
      lines.push(`${reportPreview.title}: conflicts with active report scope.`);
    } else {
      lines.push(`${reportPreview.title}: will remain unfiltered.`);
    }
  }
  return lines;
}

function FilterPreviewNotice({
  filterPreview,
  panels,
  presets,
  metricById,
}: {
  filterPreview: HighlightFilterPreview;
  panels: readonly ExplorePanelState[];
  presets: readonly PlotPreset[];
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>;
}) {
  if (!filterPreview.filter) return null;
  const reportPreview = filterPreview.reportPreview;
  const totalCount = panels.length + (reportPreview ? 1 : 0);
  const matchingCount =
    filterPreview.matchingPanelIds.length +
    (reportPreview?.status === "applied" ? 1 : 0);
  const partialCount = filterPreview.partialPanelIds?.length ?? 0;
  const conflictCount =
    (filterPreview.conflictingPanelIds?.length ?? 0) +
    (reportPreview?.status === "conflict" ? 1 : 0);
  const unaffectedCount =
    filterPreview.unaffectedPanelIds.length +
    (reportPreview?.status === "unaffected" ? 1 : 0);
  if (
    unaffectedCount === 0 &&
    partialCount === 0 &&
    conflictCount === 0 &&
    !filterPreview.alreadyApplied &&
    !reportPreview
  ) {
    return null;
  }
  const detailLines = buildFilterPreviewDetailLines({
    filterPreview,
    panels,
    presets,
    metricById,
  });

  return (
    <div className="mt-1.5 space-y-0.5 text-2xs">
      <p className="text-muted-foreground">
        {filterPreview.alreadyApplied ? (
          <>
            Preview:{" "}
            <span className="font-medium text-foreground">
              {filterPreview.filter.label}
            </span>{" "}
            is already active.
          </>
        ) : (
          <>
            Preview: {matchingCount} of {totalCount}{" "}
            {totalCount === 1 ? "panel" : "panels"} will filter by{" "}
            <span className="font-medium text-foreground">
              {filterPreview.filter.label}
            </span>
            {partialCount > 0 ? `; ${partialCount} partial` : ""}
            {conflictCount > 0 ? `; ${conflictCount} conflicting` : ""}
            {unaffectedCount > 0
              ? `; ${unaffectedCount} will remain unfiltered`
              : ""}
            .
          </>
        )}
      </p>
      {reportPreview?.status === "applied" ? (
        <p className="text-muted-foreground">
          {reportPreview.title}:{" "}
          {filterPreview.alreadyApplied ? "filtered." : "will filter."}
        </p>
      ) : null}
      {detailLines.length > 0 ? (
        <output className="block space-y-0.5 text-warning-ink">
          {detailLines.map((line) => (
            <span key={line} className="block">
              {line}
            </span>
          ))}
        </output>
      ) : null}
    </div>
  );
}

function formatDrillCapability(drill: PlotMetricDrillCapability): string {
  if (!drill.supported || drill.kind === "none") return "Summary only";
  switch (drill.kind) {
    case "entity_list":
      return drill.supportsPivot ? "Entity list + pivot" : "Entity list";
    case "expense_rows":
      return drill.supportsPivot ? "Expense rows + pivot" : "Expense rows";
    case "shipment_rows":
      return "Shipment timing rows";
    case "health_readings":
      return "HealthKit readings";
    case "coaching_days":
      return "Coaching daily replay";
  }
}

function formatMetricTimeBasis(desc: PlotMetricDescriptor): string {
  if (!desc.timeBasis) return EXPLORE_DATE_BASIS_LABELS[metricDateBasis(desc)];
  if (desc.timeBasis.basis === "entity_record" && desc.timeBasis.field) {
    return `${desc.timeBasis.label} (${desc.timeBasis.field.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()})`;
  }
  return desc.timeBasis.label;
}

export interface ExploreInspectorProps {
  view: ExploreInspectorView;
  onViewChange: (view: ExploreInspectorView) => void;
  panels: readonly ExplorePanelState[];
  activePanel: ExplorePanelState;
  dataByPanelId: ReadonlyMap<string, PlotQueryOutput | undefined>;
  dateFrom: string;
  dateTo: string;
  granularity: PlotGranularity;
  presets: readonly PlotPreset[];
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>;
  highlight: ExploreHighlight | null;
  filterPreview: HighlightFilterPreview;
  filters: readonly ExploreReportFilter[];
  /** Optional precomputed effective series requests per panel (from `evaluatePanelFilters`). */
  effectiveSeriesByPanelId?: ReadonlyMap<string, readonly PlotSeriesRequest[]>;
  onApplyHighlightFilter: () => void;
  onClearHighlight: () => void;
  onInspectHighlight: () => void;
  onSelectSeriesRow: (series: PlotSeriesOut) => void;
  /** Optional ROOT-mounted full 3-way pivot table slot. */
  pivotSlot?: ReactNode;
}

/**
 * One synchronized inspector below the Market-desk plot(s).
 *
 * Shows the active highlight (with explicit "Filter report" preview,
 * "Inspect records", and cross-panel matching values), a Rows ledger, Pivot
 * slot (with built-in grouped summary fallback), and "How calculated"
 * provenance disclosure.
 */
export function ExploreInspector({
  view,
  onViewChange,
  panels,
  activePanel,
  dataByPanelId,
  dateFrom,
  dateTo,
  granularity,
  presets,
  metricById,
  highlight,
  filterPreview,
  filters,
  effectiveSeriesByPanelId,
  onApplyHighlightFilter,
  onClearHighlight,
  onInspectHighlight,
  onSelectSeriesRow,
  pivotSlot,
}: ExploreInspectorProps) {
  const tokens = useChartTokens();
  const [showHowCalculated, setShowHowCalculated] = useState(false);

  const resolvedEffectiveSeriesByPanelId =
    effectiveSeriesByPanelId ??
    new Map(
      panels.map((panel) => [
        panel.id,
        evaluatePanelFilters(panel, filters, dateFrom, dateTo, metricById)
          .effectiveSeries,
      ]),
    );
  const activeEffectiveSeries =
    resolvedEffectiveSeriesByPanelId.get(activePanel.id) ??
    evaluatePanelFilters(activePanel, filters, dateFrom, dateTo, metricById)
      .effectiveSeries;

  const activeData = dataByPanelId.get(activePanel.id);
  const activeSeries = (activeData?.series ?? []).filter(
    (s) => s.role !== "rollup",
  );

  const selectedRows = new Set(
    activeData && highlight
      ? resolvePlotHighlight({
          highlight,
          data: activeData,
          plotted: activeSeries,
          layout: resolveEffectiveLayout(activePanel.layout, activeSeries),
          breakdownMode: activePanel.breakdown ?? "amount",
          panelId: activePanel.id,
          requests: activeEffectiveSeries,
        })
          .matches.filter(
            (match) =>
              match.seriesMatched ||
              (activePanel.id === highlight.sourcePanelId &&
                match.series === highlight.series),
          )
          .map((match) => match.series)
      : [],
  );
  // Cross-panel highlight matches (totals/axes unchanged; read-only inspection).
  const crossPanelMatches = resolveInspectorCrossPanelMatches({
    highlight,
    panels,
    dataByPanelId,
    presets,
    metricById,
    effectiveSeriesByPanelId: resolvedEffectiveSeriesByPanelId,
  });

  const highlightMetric = highlight
    ? metricById.get(highlight.series.metric)
    : undefined;
  const highlightSampleText = highlight
    ? resolveHighlightSampleText(highlight)
    : null;
  const highlightInspectable = highlight
    ? canInspectPlotSeries(highlight.series)
    : false;
  const highlightDelta =
    highlight && highlight.bucketIndex === null
      ? formatPlotDelta(
          highlight.series.total,
          highlight.series.compareTotal,
          highlight.series.unit,
        )
      : null;

  const reportPreview = filterPreview.reportPreview;
  const totalPreviewTargets = panels.length + (reportPreview ? 1 : 0);
  const matchingPreviewTargets =
    filterPreview.matchingPanelIds.length +
    (reportPreview?.status === "applied" ? 1 : 0);

  const canApplyPreviewFilter = Boolean(
    filterPreview.filter &&
    matchingPreviewTargets > 0 &&
    !filterPreview.alreadyApplied,
  );

  return (
    <section
      aria-label="Synchronized inspector"
      className="rounded-sheet border border-border bg-sheet"
    >
      {/* Inspector header strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <Row gap="xs" align="center" className="flex-wrap">
          <h2 className="text-xs font-semibold text-foreground-strong">
            Inspector
          </h2>
          <div
            role="tablist"
            aria-label="Inspector view"
            className="inline-flex rounded-well bg-well p-0.5"
          >
            {(
              [
                { id: "chart", label: "Summary" },
                { id: "rows", label: "Rows" },
                { id: "pivot", label: "Pivot" },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={view === tab.id}
                onClick={() => onViewChange(tab.id)}
                className={cn(
                  "rounded-control px-2.5 py-0.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                  view === tab.id
                    ? "bg-sheet text-foreground-strong shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </Row>

        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-expanded={showHowCalculated}
          onClick={() => setShowHowCalculated((prev) => !prev)}
          className="gap-1 text-muted-foreground hover:text-foreground"
        >
          <InfoIcon className="size-3.5" aria-hidden="true" />
          <span>How calculated</span>
          <ChevronDownIcon
            className={cn(
              "size-3 transition-transform",
              showHowCalculated ? "rotate-180" : "",
            )}
            aria-hidden="true"
          />
        </Button>
      </div>

      {/* Highlight-first action bar */}
      {highlight ? (
        <section
          aria-label="Highlighted selection"
          className="border-b border-border bg-well/50 px-3 py-2.5"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className="size-2 shrink-0 rounded-full"
                  style={{
                    backgroundColor: resolvePlotSeriesStyle(
                      highlight.series,
                      tokens,
                    ).color,
                  }}
                  aria-hidden="true"
                />
                <span className="text-xs font-semibold text-foreground-strong">
                  {highlight.label}
                </span>
                <Badge variant="secondary" size="xs">
                  Highlighted
                </Badge>
                <span className="font-mono text-xs text-foreground-strong tabular-nums">
                  {formatPlotValue(highlight.value, highlight.series.unit)}
                </span>
                {highlightDelta ? (
                  <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                    {highlightDelta.text}
                    {highlightDelta.pctText
                      ? ` (${highlightDelta.pctText})`
                      : ""}
                    <SeriesCompareNote series={[highlight.series]} />
                  </span>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
                <span>{highlightMetric?.label ?? highlight.series.metric}</span>
                <span>
                  {highlight.bucket
                    ? `${highlight.bucket.label} (${formatHumanDateRange(highlight.bucket.start, highlight.bucket.end)})`
                    : formatHumanDateRange(dateFrom, dateTo)}
                </span>
                {highlightSampleText ? (
                  <span className="font-mono tabular-nums">
                    {highlightSampleText}
                  </span>
                ) : null}
                <span>{EXPLORE_DATE_BASIS_LABELS[highlight.dateBasis]}</span>
              </div>

              {crossPanelMatches.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2 pt-1 text-2xs text-muted-foreground">
                  <span className="font-medium text-foreground">
                    Linked panels:
                  </span>
                  {crossPanelMatches.map((m) => (
                    <span
                      key={m.panelId}
                      className="inline-flex items-center gap-1 rounded-chip border border-hairline bg-sheet px-1.5 py-0.5"
                    >
                      <span>{m.panelTitle}:</span>
                      <span className="font-mono text-foreground-strong tabular-nums">
                        {m.valueText}
                      </span>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>

            <Row gap="xs" align="center" className="flex-wrap">
              {filterPreview.filter ? (
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  disabled={!canApplyPreviewFilter}
                  onClick={onApplyHighlightFilter}
                  className="gap-1"
                >
                  <FilterIcon className="size-3" aria-hidden="true" />
                  <span>
                    {filterPreview.alreadyApplied
                      ? "Filter applied"
                      : "Filter report"}
                  </span>
                  {totalPreviewTargets > 1 ? (
                    <span className="font-mono text-2xs tabular-nums opacity-90">
                      ({matchingPreviewTargets}/{totalPreviewTargets})
                    </span>
                  ) : null}
                </Button>
              ) : (
                <span className="text-2xs text-muted-foreground">
                  {filterPreview.reason}
                </span>
              )}

              {highlightInspectable ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={onInspectHighlight}
                  className="gap-1"
                >
                  <ExternalLinkIcon className="size-3" aria-hidden="true" />
                  <span>Inspect records</span>
                  <Kbd>Enter</Kbd>
                </Button>
              ) : null}

              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={onClearHighlight}
                aria-label="Clear highlight"
                className="gap-1"
              >
                <CloseIcon className="size-3" aria-hidden="true" />
                <span>Clear</span>
                <Kbd>Esc</Kbd>
              </Button>
            </Row>
          </div>
          <FilterPreviewNotice
            filterPreview={filterPreview}
            panels={panels}
            presets={presets}
            metricById={metricById}
          />
        </section>
      ) : null}

      {/* How calculated provenance disclosure */}
      {showHowCalculated ? (
        <div className="border-b border-border bg-canvas/50 px-3 py-2.5 text-xs">
          <Stack gap="xs">
            {activePanel.series.map((req, index) => {
              const desc = metricById.get(req.metric);
              if (!desc) return null;
              const requestId = req.seriesKey ?? `s${index}`;
              const exclusions = resolveRequestExclusions(
                activeData?.series,
                requestId,
              );
              return (
                <div
                  key={requestId}
                  className="flex flex-col gap-0.5 border-b border-hairline pb-2 last:border-b-0 last:pb-0"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground-strong">
                      {desc.label}
                    </span>
                    <Badge variant="outline" size="xs">
                      {formatMetricMeta(desc)}
                    </Badge>
                    <span className="text-2xs text-muted-foreground">
                      {formatMetricTimeBasis(desc)} ·{" "}
                      {EXPLORE_GRANULARITY_LABELS[granularity]} buckets ·
                      Missing: {desc.missingPolicy}
                    </span>
                  </div>
                  <p className="text-2xs text-muted-foreground">
                    {desc.description}
                  </p>
                  {desc.grain || desc.drill || desc.freshness ? (
                    <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
                      {desc.grain ? <span>Grain: {desc.grain}</span> : null}
                      {desc.drill ? (
                        <span>Drill: {formatDrillCapability(desc.drill)}</span>
                      ) : null}
                      {desc.freshness ? (
                        <span>Freshness: {desc.freshness.label}</span>
                      ) : null}
                    </div>
                  ) : null}
                  {desc.eligibility ? (
                    <p className="text-2xs text-muted-foreground">
                      Eligibility: {desc.eligibility}
                    </p>
                  ) : null}
                  {exclusions.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5 pt-0.5 text-2xs text-muted-foreground">
                      <span>Exclusions:</span>
                      {exclusions.map((ex) => (
                        <span
                          key={ex.reason}
                          className="font-mono tabular-nums"
                        >
                          {ex.reason} ({formatCount(ex.count)})
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </Stack>
        </div>
      ) : null}

      {/* View body: Summary | Rows | Pivot */}
      <div className="@container p-3">
        {view === "pivot" ? (
          pivotSlot ? (
            pivotSlot
          ) : (
            <PivotFallbackSummary
              selectedRows={selectedRows}
              series={activeSeries}
              data={activeData}
              tokens={tokens}
              onSelectRow={onSelectSeriesRow}
              requests={activeEffectiveSeries}
            />
          )
        ) : view === "rows" ? (
          <RowsLedger
            series={activeSeries}
            data={activeData}
            tokens={tokens}
            selectedRows={selectedRows}
            onSelectRow={onSelectSeriesRow}
            requests={activeEffectiveSeries}
          />
        ) : (
          <SummaryGrid
            series={activeSeries}
            data={activeData}
            tokens={tokens}
            selectedRows={selectedRows}
            onSelectRow={onSelectSeriesRow}
          />
        )}
      </div>
    </section>
  );
}

function SummaryGrid({
  series,
  data,
  tokens,
  selectedRows,
  onSelectRow,
}: {
  series: readonly PlotSeriesOut[];
  data: PlotQueryOutput | undefined;
  tokens: ReturnType<typeof useChartTokens>;
  selectedRows: ReadonlySet<PlotSeriesOut>;
  onSelectRow: (series: PlotSeriesOut) => void;
}) {
  if (!data || series.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        Select any mark or series on the plot to highlight across compatible
        panels, then filter or inspect records.
      </p>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-1.5 @md:grid-cols-2 @3xl:grid-cols-3">
      {series.slice(0, 12).map((s) => {
        const style = resolvePlotSeriesStyle(s, tokens);
        const selected = selectedRows.has(s);
        const delta = formatPlotDelta(s.total, s.compareTotal, s.unit);
        return (
          <button
            key={s.id}
            type="button"
            aria-pressed={selected}
            onClick={() => onSelectRow(s)}
            className={cn(
              "flex items-center justify-between gap-2 rounded-control border px-2.5 py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              selected
                ? "border-foreground-strong/30 bg-well"
                : "border-hairline bg-canvas/40 hover:bg-well/70",
            )}
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: style.color }}
                aria-hidden="true"
              />
              <div className="min-w-0">
                <div className="truncate text-xs font-medium text-foreground-strong">
                  {seriesDisplayLabel(s)}
                </div>
                <div className="text-2xs text-muted-foreground">
                  {EXPLORE_AGGREGATION_LABELS[s.aggregation]}
                  {s.count !== null
                    ? ` · ${formatCount(s.count)} ${s.count === 1 ? s.countNoun[0] : s.countNoun[1]}`
                    : ""}
                </div>
              </div>
            </div>
            <div className="shrink-0 text-right">
              <div className="font-mono text-xs text-foreground-strong tabular-nums">
                {formatPlotValue(s.total, s.unit, true)}
              </div>
              {delta?.pctText ? (
                <div className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {delta.pctText}
                  <SeriesCompareNote series={[s]} />
                </div>
              ) : null}
            </div>
          </button>
        );
      })}
    </div>
  );
}

const LEDGER_ROW =
  "grid grid-cols-[minmax(8rem,2fr)_minmax(4rem,1fr)_minmax(4rem,1fr)_minmax(3.5rem,1fr)_auto] items-center gap-2";

/** One row's records, read for the same window and filters as its total. */
function RowEvidence({
  id,
  series,
  data,
  requests,
  onClose,
}: {
  id: string;
  series: PlotSeriesOut;
  data: PlotQueryOutput;
  requests: readonly PlotSeriesRequest[];
  onClose: () => void;
}) {
  const selection = useMemo(
    () =>
      buildPlotEvidenceSelection(
        {
          series,
          bucketIndex: null,
          bucket: null,
          value: series.total,
          buckets: data.buckets,
        },
        data,
        { requests },
      ),
    [data, requests, series],
  );
  return (
    <div id={id} className="pb-2">
      <PlotEvidenceSlice
        selection={selection}
        requests={requests}
        onClose={onClose}
      />
    </div>
  );
}

function RowsLedger({
  series,
  data,
  tokens,
  selectedRows,
  requests,
  onSelectRow,
}: {
  series: readonly PlotSeriesOut[];
  data: PlotQueryOutput | undefined;
  tokens: ReturnType<typeof useChartTokens>;
  selectedRows: ReadonlySet<PlotSeriesOut>;
  requests: readonly PlotSeriesRequest[];
  onSelectRow: (series: PlotSeriesOut) => void;
}) {
  const evidenceId = useId();
  const [openSeriesId, setOpenSeriesId] = useState<string | null>(null);
  const openToggleRef = useRef<HTMLButtonElement>(null);
  const closeEvidence = () => {
    openToggleRef.current?.focus();
    setOpenSeriesId(null);
  };

  if (!data || series.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        No rows in the current window.
      </p>
    );
  }

  return (
    <div className="overflow-x-auto">
      <div
        aria-label="Series rows"
        className="min-w-[24rem] divide-y divide-hairline text-xs"
      >
        <div
          className={cn(
            LEDGER_ROW,
            "pb-1.5 text-2xs font-medium text-muted-foreground",
          )}
        >
          <span>Series</span>
          <span className="text-right">Value</span>
          <span className="text-right">Compare</span>
          <span className="text-right">Samples</span>
          <span className="text-right">Records</span>
        </div>

        <ul className="divide-y divide-hairline">
          {series.map((s) => {
            const style = resolvePlotSeriesStyle(s, tokens);
            const highlighted = selectedRows.has(s);
            const delta = formatPlotDelta(s.total, s.compareTotal, s.unit);
            const samples = s.meta?.sampleCount ?? s.count;
            const isOpen = openSeriesId === s.id;

            return (
              // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape bubbles from the toggle and the records it opened.
              <li
                key={s.id}
                className={highlighted ? "bg-well/70" : undefined}
                onKeyDown={(event) => {
                  if (!isOpen || event.key !== "Escape") return;
                  event.preventDefault();
                  // The desk clears its highlight on Escape; close these first.
                  event.stopPropagation();
                  closeEvidence();
                }}
              >
                <div className={cn(LEDGER_ROW, "py-1.5")}>
                  <button
                    type="button"
                    onClick={() => onSelectRow(s)}
                    className="flex min-w-0 items-center gap-1.5 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <span
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: style.color }}
                      aria-hidden="true"
                    />
                    <span className="truncate font-medium text-foreground-strong">
                      {s.path && s.path.length > 0
                        ? s.path.map((step) => step.label).join(" › ")
                        : seriesDisplayLabel(s)}
                    </span>
                  </button>
                  <span className="text-right font-mono text-foreground-strong tabular-nums">
                    {formatPlotValue(s.total, s.unit)}
                  </span>
                  <span className="text-right font-mono text-muted-foreground tabular-nums">
                    {delta ? (delta.pctText ?? delta.text) : "—"}
                    {delta && <SeriesCompareNote series={[s]} />}
                  </span>
                  <span className="text-right font-mono text-muted-foreground tabular-nums">
                    {samples !== null && samples !== undefined
                      ? formatCount(samples)
                      : "—"}
                  </span>
                  <div className="text-right">
                    {canInspectPlotSeries(s) ? (
                      <Button
                        ref={isOpen ? openToggleRef : undefined}
                        type="button"
                        size="xs"
                        variant="ghost"
                        aria-expanded={isOpen}
                        aria-controls={isOpen ? evidenceId : undefined}
                        onClick={() => setOpenSeriesId(isOpen ? null : s.id)}
                        className="gap-1"
                      >
                        Inspect
                        <ChevronDownIcon
                          className={cn(
                            "size-3 transition-transform",
                            isOpen ? "rotate-180" : "",
                          )}
                          aria-hidden="true"
                        />
                      </Button>
                    ) : (
                      <span className="text-2xs text-muted-foreground">—</span>
                    )}
                  </div>
                </div>
                {isOpen ? (
                  <RowEvidence
                    id={evidenceId}
                    series={s}
                    data={data}
                    requests={requests}
                    onClose={closeEvidence}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}

function PivotFallbackSummary({
  selectedRows,
  series,
  data,
  tokens,
  requests,
  onSelectRow,
}: {
  selectedRows: ReadonlySet<PlotSeriesOut>;
  series: readonly PlotSeriesOut[];
  data: PlotQueryOutput | undefined;
  tokens: ReturnType<typeof useChartTokens>;
  requests: readonly PlotSeriesRequest[];
  onSelectRow: (series: PlotSeriesOut) => void;
}) {
  return (
    <Stack gap="sm">
      <p className="text-2xs text-muted-foreground">
        Grouped breakdown totals for the active panel. Select a row to highlight
        or inspect its underlying records.
      </p>
      <RowsLedger
        selectedRows={selectedRows}
        series={series}
        data={data}
        tokens={tokens}
        requests={requests}
        onSelectRow={onSelectRow}
      />
    </Stack>
  );
}
