import {
  PLOT_PRESETS,
  PLOT_FORMULA_STARTER_BY_ID,
  plotSeriesRequestSchema,
  plotQueryInputSchema,
  type PlotCatalogOutput,
  type PlotBucket,
  type PlotCompareMode,
  type PlotDomain,
  type PlotGranularity,
  type PlotGroupBy,
  type PlotLayoutMode,
  type PlotMetricDescriptor,
  type PlotMetricId,
  type PlotPreset,
  type PlotQueryOutput,
  type PlotQueryInput,
  type PlotSeriesOut,
  type PlotSeriesRequest,
} from "@cubby/schemas/plot";
import { useQueries, useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import {
  lazy,
  Suspense,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { copyText } from "~/lib/clipboard";
import { SeriesCursorProvider } from "~/ui/data-ink/series-cursor";
import { Picker } from "~/ui/forms/picker";
import { AddIcon } from "~/ui/icons/add.gen";
import { CheckIcon } from "~/ui/icons/check.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { FilterIcon } from "~/ui/icons/filter.gen";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { SortIcon } from "~/ui/icons/sort.gen";
import { UndoIcon } from "~/ui/icons/undo.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { LoadingLine } from "~/ui/primitives/loading-line";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { AnalyticsRangeControls, QueryErrorSheet } from "./analytics-chrome";
import { ExploreInspector } from "./explore-inspector";
import { validateReportFilterAddition } from "./explore-link";
import type { ExploreDeskLayout, ExploreSearch } from "./explore-search";
import type { ExploreWorkbenchSlots } from "./explore-slots";
import {
  EXPLORE_DOMAIN_LABELS,
  EXPLORE_DATE_BASIS_LABELS,
  metricDateBasis,
  EXPLORE_GRANULARITY_LABELS,
  EXPLORE_GROUP_BY_LABELS,
  MAX_DIMENSIONS,
  MAX_SERIES,
  assignStableSeriesKeys,
  buildExploreStarters,
  buildHighlightFromTarget,
  checkMeasureAddition,
  compatibleCompareModes,
  compatibleGranularities,
  defaultGroupByForMetric,
  evaluatePanelFilters,
  formatMetricMeta,
  getSeriesDimensions,
  panelDisplayTitle,
  panelFromPreset,
  parseExploreSearch,
  previewHighlightAsFilter,
  resizeDeskPanels,
  serializeExploreState,
  swapDeskPanels,
  withSeriesDimensions,
  type ExploreDeskState,
  type ExploreHighlight,
  type ExplorePanelState,
  type ExploreStarterItem,
} from "./explore-state";
import { ExploreWatchlist } from "./explore-watchlist";
import { type PlotCanvasProps, type PlotInspectTarget } from "./plot-canvas";
import {
  PlotEvidenceInspector,
  usePlotEvidence,
} from "./plot-evidence-inspector";
import { canInspectPlotSeries } from "./plot-evidence-inspector-model";
import { PlotFacets } from "./plot-facets";
import {
  ALL_TIME_SEARCH_VALUE,
  formatHumanDateRange,
  plotUnitLabel,
} from "./plot-format";
import { PLOT_DOMAIN_ICONS, PLOT_METRIC_ICONS } from "./plot-icons";
import { shareLayoutUnavailableReason } from "./plot-layout";
import { evaluateReportFilters } from "./plot-report-linking";
import { reportIdSchema, reportTitles } from "./plot-report-state";
import { useAnalyticsWindow } from "./use-analytics-window";
const ShipmentExploreEvidence = lazy(async () => ({
  default: (await import("~/domains/shipment/ui/shipment-explore-evidence"))
    .ShipmentExploreEvidence,
}));
const PlotReport = lazy(async () => ({
  default: (await import("./plot-report")).PlotReport,
}));
const ExploreEventStrip = lazy(async () => ({
  default: (await import("./explore-event-strip")).ExploreEventStrip,
}));
const FormulaWorkspace = lazy(async () => ({
  default: (await import("./formula-workspace")).FormulaWorkspace,
}));
const PlotLedger = lazy(async () => ({
  default: (await import("./plot-ledger")).PlotLedger,
}));

export type { ExploreWorkbenchSlots } from "./explore-slots";

const MAX_UNDO_STACK = 30;

const LAYOUT_OPTIONS: ReadonlyArray<{ id: PlotLayoutMode; label: string }> = [
  { id: "auto", label: "Auto" },
  { id: "overlay", label: "Overlay" },
  { id: "lanes", label: "Synced lanes" },
  { id: "normalized", label: "Indexed" },
  { id: "breakdown", label: "Breakdown" },
  { id: "donut", label: "Donut" },
  { id: "scatter", label: "Relationship" },
];

const COMPARE_OPTIONS: ReadonlyArray<{ id: PlotCompareMode; label: string }> = [
  { id: "none", label: "No compare" },
  { id: "previous_period", label: "Prior period" },
  { id: "prior_year", label: "Prior year" },
];

const DESK_LAYOUT_OPTIONS: ReadonlyArray<{
  value: ExploreDeskLayout;
  label: string;
}> = [
  { value: "focus", label: "Focus" },
  { value: "pair", label: "Pair" },
  { value: "main-2", label: "Main + 2" },
];

interface ExploreSearchChangeOptions {
  replace?: boolean;
}

interface ExploreWorkbenchProps {
  search: ExploreSearch;
  onSearchChange: (
    next: ExploreSearch,
    options?: ExploreSearchChangeOptions,
  ) => void;
  /** Optional ROOT-mounted extension slots (formula builder, event bands, pivot, reports). */
  slots?: ExploreWorkbenchSlots;
  /** Optional PlotCanvas renderer override for dependency injection in tests. */
  renderCanvas?: (props: PlotCanvasProps) => ReactNode;
}
export function ExploreWorkbench(props: ExploreWorkbenchProps) {
  const catalog = useQuery(
    plot.catalog.queryOptions({ includeCatalogSpecs: true }),
  );
  if (catalog.error && !catalog.data)
    return <QueryErrorSheet label="Chart catalog" error={catalog.error} />;
  if (!catalog.data) return <Skeleton className="h-64 w-full" />;
  return <ResolvedWorkbench {...props} catalog={catalog.data} />;
}
function panelIsUnbounded(
  all: boolean,
  resolution: ReturnType<typeof evaluatePanelFilters>,
) {
  return all && !resolution.appliedFilters.some((filter) => filter.dateSpan);
}

function ResolvedWorkbench({
  search,
  onSearchChange,
  slots,
  renderCanvas,
  catalog,
}: ExploreWorkbenchProps & { catalog: PlotCatalogOutput }) {
  const evidence = usePlotEvidence();
  const [inspectedPair, setInspectedPair] = useState<
    | (import("./plot-relationship").PlotRelationshipPairInspection & {
        source: PlotQueryOutput;
        requests: readonly PlotSeriesRequest[];
      })
    | null
  >(null);
  useEffect(() => {
    setInspectedPair(null);
  }, [search]);

  const metrics = catalog.metrics;
  const presets: readonly PlotPreset[] = catalog.presets ?? PLOT_PRESETS;
  const metricById = useMemo(
    () =>
      new Map<PlotMetricId, PlotMetricDescriptor>(
        metrics.map((m) => [m.id, m]),
      ),
    [metrics],
  );

  // Parse versioned or legacy v1 search params with automatic repair.
  const deskState = useMemo(
    () =>
      parseExploreSearch(search, presets, metrics, {
        healthAuthorized: catalog.healthAuthorized,
        allowedOverlays: new Set(["outings"]),
      }),
    [metrics, presets, search, catalog.healthAuthorized],
  );

  const { memberStatus, members, memberLabels } = useRelationshipMembers(
    catalog,
    deskState,
    metricById,
  );
  const resolvedActivePanelId = deskState.activePanelId;
  const setActivePanelId = (activePanelId: string) => {
    if (activePanelId !== deskState.activePanelId)
      onSearchChange(
        serializeExploreState({ ...deskState, activePanelId }, presets),
        { replace: true },
      );
  };
  const activePanelIndex = Math.max(
    0,
    deskState.panels.findIndex((p) => p.id === resolvedActivePanelId),
  );
  const activePanel = deskState.panels[activePanelIndex]!;

  // Transient highlight (never written to URL; Escape clears without clearing filters).
  const [selection, setSelection] = useState<{
    highlight: ExploreHighlight;
    scope: string;
  } | null>(null);
  const scope = JSON.stringify([
    deskState.from,
    deskState.to,
    deskState.granularity,
    deskState.compare,
    deskState.filters,
    deskState.panels
      .map((p) => [p.id, p.series, p.formulas, p.granularity, p.compare])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  ]);
  const highlight = selection?.scope === scope ? selection.highlight : null;
  const setHighlight = useCallback(
    (next: ExploreHighlight | null) =>
      setSelection(next ? { highlight: next, scope } : null),
    [scope],
  );
  useEffect(() => {
    setSelection((current) => (current?.scope === scope ? current : null));
  }, [scope]);
  const [undoStack, setUndoStack] = useState<ExploreSearch[]>([]);
  const [repairsDismissed, setRepairsDismissed] = useState(false);
  const [editNotice, setEditNotice] = useState("");
  const [copiedLink, setCopiedLink] = useState(false);
  const [starterPickerOpen, setStarterPickerOpen] = useState(false);
  const [preBrush, setPreBrush] = useState<{
    from?: string;
    to?: string;
  } | null>(null);

  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  // Commit a new DeskState into versioned URL search params (pushing history for Back/Forward).
  const commitState = useCallback(
    (
      next: ExploreDeskState,
      options?: { replace?: boolean; skipUndo?: boolean },
    ) => {
      if (!options?.skipUndo) {
        setUndoStack((prev) => [...prev.slice(-(MAX_UNDO_STACK - 1)), search]);
      }
      setEditNotice("");
      setRepairsDismissed(false);
      const serialized = serializeExploreState(next, presets);
      onSearchChange(serialized, { replace: options?.replace ?? false });
    },
    [onSearchChange, presets, search],
  );

  const handleUndo = useCallback(() => {
    const previous = undoStack.at(-1);
    if (!previous) return;
    setUndoStack((stack) => stack.slice(0, -1));
    evidence.close();
    setSelection(null);
    setPreBrush(null);
    onSearchChange(previous, { replace: false });
  }, [evidence, onSearchChange, undoStack]);

  const activePreset = useMemo(
    () =>
      activePanel.presetId
        ? presets.find((p) => p.id === activePanel.presetId)
        : undefined,
    [activePanel.presetId, presets],
  );

  const analyticsWindow = useAnalyticsWindow({
    value: { from: deskState.from, to: deskState.to },
    onChange: (next) => {
      evidence.close();
      setSelection(null);
      setPreBrush(null);
      commitState({
        ...deskState,
        from: next.from,
        to: next.to,
        compare:
          next.from === ALL_TIME_SEARCH_VALUE ? "none" : deskState.compare,
      });
    },
    defaultRange: "1y",
    fallbackDays: initialPanelDays(deskState, activePanel, activePreset),
  });
  const { isAllTime, dateFrom, dateTo } = analyticsWindow;

  // Evaluate explicit report filters per panel (preserving unaffected panels honestly).
  const panelResolutions = useMemo(
    () =>
      deskState.panels.map((panel) =>
        evaluatePanelFilters(
          panel,
          deskState.filters,
          dateFrom,
          dateTo,
          metricById,
        ),
      ),
    [dateFrom, dateTo, deskState.filters, deskState.panels, metricById],
  );

  // queryOptions validates eagerly. A panel awaiting repair has no valid
  // request, but keeps its own position and controls alongside valid panels.
  const panelInputs = panelResolutions.map((res, index) => {
    if (!res.effectiveSeries.length) return null;
    const panel = deskState.panels[index]!;
    const unbounded = panelIsUnbounded(isAllTime, res);
    return plotQueryInputSchema.safeParse({
      dateFrom: res.effectiveDateFrom,
      dateTo: res.effectiveDateTo,
      granularity: panel.granularity ?? deskState.granularity,
      compare: unbounded ? "none" : (panel.compare ?? deskState.compare),
      trimLeadingEmpty: unbounded || undefined,
      series: res.effectiveSeries,
      formulas: panel.formulas,
    });
  });
  const queryIndexes = panelInputs.flatMap((input, index) =>
    input?.success ? [index] : [],
  );
  const results = useQueries({
    queries: panelInputs.flatMap((input) =>
      input?.success ? [plot.query.queryOptions(input.data)] : [],
    ),
  });
  const panelQueries = panelInputs.map(
    (input, index) =>
      results[queryIndexes.indexOf(index)] ?? {
        data: undefined,
        isLoading: false,
        error: input && !input.success ? input.error : null,
      },
  );

  const dataByPanelId = useMemo(() => {
    const map = new Map<string, PlotQueryOutput | undefined>();
    deskState.panels.forEach((panel, idx) => {
      map.set(panel.id, panelQueries[idx]?.data);
    });
    return map;
  }, [deskState.panels, panelQueries]);

  const unaffectedByPanelId = useMemo(() => {
    const map = new Map<string, number>();
    deskState.panels.forEach((panel, idx) => {
      map.set(panel.id, panelResolutions[idx]?.unaffectedFilters.length ?? 0);
    });
    return map;
  }, [deskState.panels, panelResolutions]);

  const effectiveSeriesByPanelId = useMemo(
    () =>
      new Map(
        deskState.panels.map((panel, idx) => [
          panel.id,
          panelResolutions[idx]!.effectiveSeries,
        ]),
      ),
    [deskState.panels, panelResolutions],
  );

  const activePanelQuery = panelQueries[activePanelIndex];
  const activePanelData = activePanelQuery?.data;
  const activeResolution = panelResolutions[activePanelIndex]!;
  const inspectActive = (target: PlotInspectTarget, data: PlotQueryOutput) =>
    evidence.inspect(target, data, {
      requests: activeResolution.effectiveSeries,
    });
  const activeGranularity = activePanel.granularity ?? deskState.granularity;
  const activeUnbounded = panelIsUnbounded(isAllTime, activeResolution);
  const activeCompare = activeUnbounded
    ? "none"
    : (activePanel.compare ?? deskState.compare);

  // Compatibility checks & disabled reasons for the active panel.
  const granularityCompat = useMemo(
    () => compatibleGranularities(activePanel.series, metricById),
    [activePanel.series, metricById],
  );
  const compareCompat = useMemo(
    () =>
      compatibleCompareModes(activePanel.series, activeUnbounded, metricById),
    [activePanel.series, activeUnbounded, metricById],
  );

  const donutReason = useMemo(() => {
    if (activePanelData)
      return shareLayoutUnavailableReason(activePanelData.series);
    if (activePanel.series.length !== 1)
      return "Shares need a single measure split into parts";
    const desc = metricById.get(activePanel.series[0]!.metric);
    return desc && !desc.additive
      ? "These values do not add up to a whole (averages or percentiles)"
      : null;
  }, [activePanel.series, activePanelData, metricById]);

  const scatterReason =
    activePanel.series.length < 2
      ? "Scatter needs at least two measures"
      : undefined;

  // Starters enriched with unit/grouping metadata for search and domain quick-picks.
  const allStarters = useMemo(
    () => buildExploreStarters(presets, metricById),
    [metricById, presets],
  );
  const primarySeriesRequest = activePanel.series[0];
  const primarySeriesDesc =
    primarySeriesRequest && metricById.get(primarySeriesRequest.metric);
  const activeDomain: PlotDomain | undefined =
    activePreset?.domain ?? primarySeriesDesc?.domain;
  const domainStarters = useMemo(
    () =>
      activeDomain
        ? allStarters.filter((s) => s.preset.domain === activeDomain)
        : allStarters.slice(0, 4),
    [activeDomain, allStarters],
  );

  // Helper to update the active panel cleanly.
  const updatePanelAt = useCallback(
    (
      index: number,
      updater: (panel: ExplorePanelState) => ExplorePanelState,
      deskOverrides?: Partial<ExploreDeskState>,
    ) => {
      const nextPanels = deskState.panels.map((p, i) =>
        i === index ? updater(p) : p,
      );
      commitState({
        ...deskState,
        ...deskOverrides,
        panels: nextPanels,
      });
    },
    [commitState, deskState],
  );

  const applyStarterToActive = useCallback(
    (preset: PlotPreset) => {
      evidence.close();
      setSelection(null);
      const nextPanel = panelFromPreset(activePanel.id, preset);
      if (deskState.deskLayout === "focus") {
        commitState({
          ...deskState,
          from: undefined,
          to: undefined,
          granularity: preset.granularity,
          compare: preset.compare,
          panels: [nextPanel],
        });
      } else {
        updatePanelAt(activePanelIndex, () => ({
          ...nextPanel,
          granularity:
            preset.granularity !== deskState.granularity
              ? preset.granularity
              : undefined,
        }));
      }
    },
    [
      activePanel.id,
      activePanelIndex,
      commitState,
      deskState,
      evidence,
      updatePanelAt,
    ],
  );

  const resetToStarter = useCallback(() => {
    evidence.close();
    setSelection(null);
    setPreBrush(null);
    const starter = activePreset ?? presets[0];
    if (!starter) return;
    commitState({
      ...deskState,
      deskLayout: "focus",
      from: undefined,
      to: undefined,
      granularity: starter.granularity,
      compare: starter.compare,
      filters: [],
      view: "chart",
      panels: [panelFromPreset("p1", starter)],
      activePanelId: "p1",
      repairs: [],
    });
  }, [activePreset, commitState, deskState, evidence, presets]);

  const updateActiveSeries = useCallback(
    (nextSeries: PlotSeriesRequest[], nextGranularity?: PlotGranularity) => {
      evidence.close();
      setSelection(null);
      const retained = new Set(nextSeries.map((s) => s.seriesKey));
      const removed = new Set(
        activePanel.series
          .map((s) => s.seriesKey)
          .filter((k) => !retained.has(k)),
      );
      const dependent = activePanel.formulas?.find((f) =>
        f.expression.nodes.some(
          (n) => n.op === "ref" && removed.has(n.requestId),
        ),
      );
      if (dependent) {
        setEditNotice(
          "Edit or remove “" +
            dependent.label +
            "” first. It uses this measure.",
        );
        return;
      }
      const isSingle = deskState.panels.length === 1;
      const usesStarterRange =
        isSingle &&
        !deskState.from &&
        initialPanelDays(deskState, activePanel, activePreset) !== undefined;
      updatePanelAt(
        activePanelIndex,
        (panel) => ({
          ...panel,
          presetId: undefined,
          series: assignStableSeriesKeys(nextSeries),
          seriesDisplay:
            panel.seriesDisplay &&
            Object.fromEntries(
              Object.entries(panel.seriesDisplay).filter(
                ([key]) => !removed.has(key),
              ),
            ),
          ledger: undefined,
          starterId: undefined,
          granularity: nextGranularity
            ? isSingle
              ? undefined
              : nextGranularity
            : panel.granularity,
        }),
        {
          ...(nextGranularity && isSingle
            ? { granularity: nextGranularity }
            : {}),
          ...(usesStarterRange ? { from: dateFrom, to: dateTo } : {}),
        },
      );
    },
    [
      activePanel,
      activePanelIndex,
      activePreset,
      dateFrom,
      dateTo,
      deskState,
      evidence,
      updatePanelAt,
    ],
  );

  const addMeasureInSeparatePanel = useCallback(
    (metric: PlotMetricDescriptor) => {
      evidence.close();
      setSelection(null);
      if (deskState.panels.length >= 3) return;
      const nextDeskLayout: ExploreDeskLayout =
        deskState.panels.length === 1 ? "pair" : "main-2";
      const resized = resizeDeskPanels(
        deskState.panels,
        nextDeskLayout,
        presets,
      );
      const targetIdx = deskState.panels.length;
      const compatibleG = metric.supportedGranularities.includes(
        deskState.granularity,
      )
        ? undefined
        : metric.supportedGranularities[0];
      const nextPanels = resized.map<ExplorePanelState>((p, i) =>
        i === targetIdx
          ? {
              id: p.id,
              title: metric.label,
              series: [
                {
                  metric: metric.id,
                  groupBy: defaultGroupByForMetric(metric),
                },
              ],
              granularity: compatibleG,
              layout: "auto",
              trendline: "none",
            }
          : p,
      );
      commitState({
        ...deskState,
        from: analyticsWindow.storedFrom,
        to: dateTo,
        activePanelId: nextPanels[targetIdx]!.id,
        deskLayout: nextDeskLayout,
        panels: nextPanels,
      });
    },
    [
      analyticsWindow.storedFrom,
      dateTo,
      commitState,
      deskState,
      evidence,
      presets,
    ],
  );

  const handleBrushWindow = useCallback(
    (start: PlotBucket, end: PlotBucket) => {
      const from = start.start < dateFrom ? dateFrom : start.start;
      const to = end.end > dateTo ? dateTo : end.end;
      if (from === dateFrom && to === dateTo) return;
      evidence.close();
      setSelection(null);
      setPreBrush(
        (saved) => saved ?? { from: deskState.from, to: deskState.to },
      );
      commitState({ ...deskState, from, to });
    },
    [commitState, dateFrom, dateTo, deskState, evidence],
  );

  const resetBrushWindow = useCallback(() => {
    if (!preBrush) return;
    evidence.close();
    setSelection(null);
    commitState({ ...deskState, from: preBrush.from, to: preBrush.to });
    setPreBrush(null);
  }, [commitState, deskState, evidence, preBrush]);

  // Highlight-first filter preview & explicit "Filter report" application.
  const filterPreview = useMemo(
    () =>
      previewHighlightAsFilter(highlight, deskState.panels, metricById, {
        filters: deskState.filters,
        dateFrom,
        dateTo,
        report: deskState.report,
        evaluateReport: evaluateReportFilters,
      }),
    [
      dateFrom,
      dateTo,
      deskState.filters,
      deskState.panels,
      deskState.report,
      highlight,
      metricById,
    ],
  );

  const applyHighlightFilter = useCallback(() => {
    const candidate = filterPreview.filter;
    if (!candidate) return;
    const alreadyApplied = deskState.filters.some((f) => f.id === candidate.id);
    if (alreadyApplied) return;
    const invalid = validateReportFilterAddition(candidate, deskState.filters);
    if (invalid) {
      setEditNotice(invalid);
      return;
    }
    setSelection(null);
    commitState({
      ...deskState,
      filters: [...deskState.filters, candidate],
    });
  }, [commitState, deskState, filterPreview.filter]);

  const removeFilter = useCallback(
    (filterId: string) => {
      commitState({
        ...deskState,
        filters: deskState.filters.filter((f) => f.id !== filterId),
      });
    },
    [commitState, deskState],
  );

  const resetFilters = useCallback(() => {
    if (deskState.filters.length === 0) return;
    commitState({ ...deskState, filters: [] });
  }, [commitState, deskState]);

  const inspectHighlight = useCallback(() => {
    if (!highlight || !canInspectPlotSeries(highlight.series)) return;
    const panelData = dataByPanelId.get(highlight.sourcePanelId);
    if (!panelData) return;
    evidence.inspect(
      {
        series: highlight.series,
        bucketIndex: highlight.bucketIndex ?? null,
        bucket: highlight.bucket ?? null,
        value: highlight.value,
        buckets: panelData.buckets,
      },
      panelData,
      {
        requests:
          panelResolutions[
            deskState.panels.findIndex((p) => p.id === highlight.sourcePanelId)
          ]?.effectiveSeries,
      },
    );
  }, [dataByPanelId, evidence, highlight, deskState.panels, panelResolutions]);

  // Keyboard shortcuts: Escape clears highlight (not filters), Enter inspects, Cmd/Ctrl+Z undoes.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inEditable =
        target &&
        ((target.tagName === "INPUT" &&
          target.getAttribute("type") !== "range") ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);
      if (inEditable) return;

      if (event.key === "Escape" && highlight) {
        event.preventDefault();
        setSelection(null);
        return;
      }
      if (
        event.key === "Enter" &&
        highlight &&
        canInspectPlotSeries(highlight.series) &&
        target?.tagName !== "BUTTON" &&
        target?.tagName !== "A"
      ) {
        event.preventDefault();
        inspectHighlight();
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === "z" &&
        !event.shiftKey
      ) {
        if (undoStack.length > 0) {
          event.preventDefault();
          handleUndo();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleUndo, highlight, inspectHighlight, undoStack.length]);

  const copyShareLink = useCallback(() => {
    if (typeof window === "undefined") return;
    // The Cubby app's embed flag means nothing to whoever opens the link.
    const url = new URL(window.location.href);
    url.searchParams.delete("nativeWorkspace");
    void copyText(url.href).then((copied) => {
      if (!copied) {
        setCopiedLink(false);
        setEditNotice("Couldn’t copy the report link. Try again.");
        return;
      }
      setCopiedLink(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedLink(false), 1800);
    });
  }, []);

  // Slot contexts for ROOT extensions.
  const formulaSlotCtx = useMemo(
    () => ({
      activePanel,
      metrics,
      dateFrom,
      dateTo,
      granularity: activeGranularity,
      addSeries: (req: PlotSeriesRequest) => {
        if (activePanel.series.length >= MAX_SERIES) return;
        updateActiveSeries([...activePanel.series, req]);
      },
      updateSeries: (nextSeries: PlotSeriesRequest[]) =>
        updateActiveSeries(nextSeries),
    }),
    [
      activeGranularity,
      activePanel,
      dateFrom,
      dateTo,
      metrics,
      updateActiveSeries,
    ],
  );

  const eventBandsSlotCtx = useMemo(
    () => ({
      dateFrom,
      dateTo,
      granularity: deskState.granularity,
      enabledSources: deskState.overlays,
      onToggleSource: (sourceId: string) => {
        const next = deskState.overlays.includes(sourceId)
          ? deskState.overlays.filter((id) => id !== sourceId)
          : [...deskState.overlays, sourceId];
        commitState({ ...deskState, overlays: next });
      },
      onSetSources: (sourceIds: readonly string[]) => {
        commitState({ ...deskState, overlays: [...new Set(sourceIds)] });
      },
    }),
    [commitState, dateFrom, dateTo, deskState],
  );

  const renderPanelCard = (panel: ExplorePanelState, index: number) => {
    const query = panelQueries[index]!;
    const res = panelResolutions[index]!;
    const isActive = panel.id === activePanel.id;
    const panelGranularity = panel.granularity ?? deskState.granularity;
    const displayedDateFrom =
      (isAllTime ? query.data?.dateFrom : undefined) ?? res.effectiveDateFrom;
    const displayedDateTo = query.data?.dateTo ?? res.effectiveDateTo;
    const title = panelDisplayTitle(panel, presets, metricById);
    const unaffectedCount = res.unaffectedFilters.length;
    const isMulti = deskState.panels.length > 1;

    const handlePanelSeriesClick = (target: PlotInspectTarget) => {
      setActivePanelId(panel.id);
      const nextHighlight = buildHighlightFromTarget(
        panel.id,
        panel,
        target,
        metricById,
        { effectiveSeries: res.effectiveSeries },
      );
      // Clicking the already-highlighted mark a second time opens records if drillable.
      if (
        highlight &&
        highlight.sourcePanelId === panel.id &&
        highlight.series.id === target.series.id &&
        highlight.bucketIndex === target.bucketIndex &&
        canInspectPlotSeries(target.series) &&
        query.data
      ) {
        evidence.inspect(target, query.data, {
          requests: panelResolutions[index]?.effectiveSeries,
        });
        return;
      }
      setHighlight(nextHighlight);
    };

    const panelHeaderExtra = slots?.panelHeaderExtra?.({
      panel,
      panelIndex: index,
      isActive,
      data: query.data,
      dateFrom: displayedDateFrom,
      dateTo: displayedDateTo,
      granularity: panelGranularity,
    });

    const headerControls = (
      <Row gap="xs" align="center" className="flex-wrap">
        {unaffectedCount > 0 ? (
          <Badge
            variant="outline"
            size="xs"
            title={`Not filtered by: ${res.unaffectedFilters.map((f) => f.label).join(", ")}`}
          >
            Unfiltered
          </Badge>
        ) : null}
        {panel.granularity && isMulti ? (
          <Badge variant="secondary" size="xs">
            {EXPLORE_GRANULARITY_LABELS[panel.granularity]}
          </Badge>
        ) : null}
        {isMulti && index > 0 ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={(e) => {
              e.stopPropagation();
              commitState({
                ...deskState,
                panels: swapDeskPanels(deskState.panels, 0, index),
              });
            }}
            aria-label={
              deskState.deskLayout === "pair"
                ? "Swap panels"
                : `Promote panel ${index + 1} to main`
            }
            className="gap-1"
          >
            <SortIcon className="size-3" aria-hidden="true" />
            <span>
              {deskState.deskLayout === "pair" ? "Swap" : "Make main"}
            </span>
          </Button>
        ) : null}
        {panelHeaderExtra}
      </Row>
    );

    const localPeriods = query.data?.buckets.map((b) => b.key) ?? [];
    const canvasProps: PlotCanvasProps | null = query.data
      ? {
          data: query.data,
          layout: panel.layout,
          breakdownMode: panel.breakdown ?? "amount",
          onBreakdownModeChange: (breakdown) =>
            updatePanelAt(index, (p) => ({ ...p, breakdown })),
          onBrushRange: handleBrushWindow,
          highlight,
          highlightPanelId: panel.id,
          scaleMode: panel.scaleMode,
          onScaleModeChange: (scaleMode) =>
            updatePanelAt(index, (p) => ({ ...p, scaleMode })),
          gapMode: panel.gapMode,
          onGapModeChange: (gapMode) =>
            updatePanelAt(index, (p) => ({ ...p, gapMode })),
          seriesDisplay: panel.seriesDisplay,
          relationshipContext: {
            defaultMember: memberStatus.data?.member,
            memberLabels,
            onChooseMember: deskState.filters.some(
              (f) =>
                f.filterKey === "member" || f.filterKey === "ledgerPartyId",
            )
              ? undefined
              : (value, requestIds) => {
                  const member = members?.find(
                    (candidate) => candidate.id === value,
                  );
                  if (!member) return;
                  updatePanelAt(
                    index,
                    (p) => ({
                      ...p,
                      presetId: undefined,
                      starterId: undefined,
                      series: p.series.map((req, i) =>
                        requestIds.includes(req.seriesKey ?? "s" + i)
                          ? {
                              ...req,
                              filters: { ...req.filters, member: member.id },
                            }
                          : req,
                      ),
                    }),
                    { from: analyticsWindow.storedFrom, to: dateTo },
                  );
                },
            requests: panelResolutions[index]!.effectiveSeries,
          },
          relationship: panel.relationship,
          onRelationshipChange: (relationship) =>
            updatePanelAt(index, (p) => ({ ...p, relationship })),
          onInspectPair: (pair) =>
            setInspectedPair({
              ...pair,
              source: query.data,
              requests: panelResolutions[index]!.effectiveSeries,
            }),
          trendline: panel.trendline,
          onTrendlineChange: (next) =>
            updatePanelAt(index, (p) => ({ ...p, trendline: next })),
          title,
          subtitle: `${formatHumanDateRange(displayedDateFrom, displayedDateTo)} · ${panelDateBases(panel, metricById)} · ${EXPLORE_GRANULARITY_LABELS[panelGranularity]} buckets${
            query.data.compareRange
              ? ` · vs ${formatHumanDateRange(query.data.compareRange.dateFrom, query.data.compareRange.dateTo)}`
              : ""
          }`,
          height:
            deskState.deskLayout === "focus"
              ? 380
              : index === 0 && deskState.deskLayout === "main-2"
                ? 340
                : 290,
          showNetLine: panel.series.some(
            (s) =>
              getSeriesDimensions(s).length > 0 &&
              metricById.get(s.metric)?.unit === "currency_cents",
          ),
          onSeriesClick: handlePanelSeriesClick,
          onInspect: (target) => {
            if (query.data)
              evidence.inspect(target, query.data, {
                requests: panelResolutions[index]!.effectiveSeries,
              });
          },
          headerControls,
          csvFilename: `cubby-explore-${panel.id}-${displayedDateFrom}-${displayedDateTo}.csv`,
        }
      : null;

    const chart =
      canvasProps &&
      (renderCanvas ? (
        renderCanvas(canvasProps)
      ) : (
        <PlotFacets
          canvas={canvasProps}
          state={panel.facets}
          onChange={(facets) => updatePanelAt(index, (p) => ({ ...p, facets }))}
        />
      ));
    return (
      <section
        key={panel.id}
        aria-label={title}
        onKeyDownCapture={(event) => {
          if (event.key === "Escape" && highlight) setSelection(null);
        }}
        onFocusCapture={() => {
          if (isMulti && !isActive) setActivePanelId(panel.id);
        }}
        className={cn(
          "min-w-0 rounded-sheet transition-shadow",
          isMulti && isActive ? "ring-1 ring-foreground-strong/25" : "",
        )}
      >
        <PanelScope resolution={res} metrics={metricById} />
        {query.isLoading && !query.data ? (
          <Skeleton className="h-[360px] w-full rounded-sheet" />
        ) : query.error ? (
          <QueryErrorSheet label={title} error={query.error} />
        ) : query.data && canvasProps ? (
          <Stack gap="xs">
            {query.data.warnings.length > 0 ? (
              <Row gap="xs" className="flex-wrap">
                {query.data.warnings.map((w) => (
                  <Badge key={w} variant="secondary" size="xs">
                    {w}
                  </Badge>
                ))}
              </Row>
            ) : null}
            <SeriesCursorProvider periods={localPeriods}>
              {chart}
            </SeriesCursorProvider>
          </Stack>
        ) : null}
      </section>
    );
  };

  const linkedReport = () => (
    <>
      <Row className="flex-wrap" gap="xs">
        <Picker
          mode="choose"
          label="Linked report"
          value={deskState.report?.id ?? "none"}
          options={[
            { value: "none", label: "Add report" },
            ...reportIdSchema.options
              .filter(
                (id) =>
                  catalog.healthAuthorized ||
                  !["sleep-after-concerts", "festival-activity"].includes(id),
              )
              .map((id) => ({ value: id, label: reportTitles[id] })),
          ]}
          onValueChange={(value) => {
            const parsed = reportIdSchema.safeParse(value);
            commitState({
              ...deskState,
              report: parsed.success
                ? {
                    id: parsed.data,
                    member: activePanel.series[0]?.filters?.member,
                  }
                : undefined,
            });
          }}
        />
        {deskState.report && (
          <Button
            variant="ghost"
            size="xs"
            onClick={() => commitState({ ...deskState, report: undefined })}
          >
            Remove report
          </Button>
        )}
      </Row>
      <Suspense fallback={<Skeleton className="h-16" />}>
        {deskState.report && (
          <PlotReport
            state={deskState.report}
            filters={deskState.filters}
            highlight={highlight}
            onClearHighlight={() => setSelection(null)}
            dateFrom={dateFrom}
            dateTo={dateTo}
            onChange={(report) => commitState({ ...deskState, report })}
          />
        )}
      </Suspense>
    </>
  );
  return (
    <PlotEvidenceInspector
      requests={panelResolutions[activePanelIndex]?.effectiveSeries}
      selection={evidence.selection}
      onClose={evidence.close}
    >
      <Stack gap="md">
        {slots?.specializedReportBanner?.({
          state: deskState,
          dateFrom,
          dateTo,
          activePanel,
          filters: deskState.filters,
        })}

        {/* Market desk top rail: period, starter, add measure, break down, layout & actions */}
        <div className="flex flex-col gap-2 border-b border-border pb-3">
          <Row justify="between" align="center" className="flex-wrap gap-2">
            <Row gap="xs" align="center" className="flex-wrap">
              <AnalyticsRangeControls
                analyticsWindow={analyticsWindow}
                label="Explore date range"
                showDates
              />
              {preBrush ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={resetBrushWindow}
                >
                  <CloseIcon aria-hidden="true" className="size-3" />
                  Reset zoom
                </Button>
              ) : null}
            </Row>

            <Row gap="xs" align="center" className="flex-wrap">
              <StarterPicker
                starters={allStarters}
                activePresetId={activePanel.presetId}
                open={starterPickerOpen}
                onOpenChange={setStarterPickerOpen}
                onApply={applyStarterToActive}
              />
              <MeasurePicker
                metrics={metrics}
                activePanel={activePanel}
                panelGranularity={activeGranularity}
                metricById={metricById}
                onToggle={(metric) => {
                  const existingIdx = activePanel.series.findIndex(
                    (s) => s.metric === metric.id,
                  );
                  if (existingIdx >= 0) {
                    if (activePanel.series.length <= 1) return;
                    updateActiveSeries(
                      activePanel.series.filter((_, i) => i !== existingIdx),
                    );
                    return;
                  }
                  updateActiveSeries([
                    ...activePanel.series,
                    {
                      metric: metric.id,
                      groupBy: defaultGroupByForMetric(metric),
                    },
                  ]);
                }}
                onSwitchGranularityAndAdd={(metric, nextGranularity) => {
                  updateActiveSeries(
                    [
                      ...activePanel.series,
                      {
                        metric: metric.id,
                        groupBy: defaultGroupByForMetric(metric),
                      },
                    ],
                    nextGranularity,
                  );
                }}
                onOpenSeparatePanel={
                  deskState.panels.length < 3
                    ? addMeasureInSeparatePanel
                    : undefined
                }
              />
              {primarySeriesRequest && (
                <BreakdownPicker
                  request={primarySeriesRequest}
                  desc={primarySeriesDesc}
                  onChange={(nextDims) =>
                    updateActiveSeries(
                      activePanel.series.map((s, i) =>
                        i === 0 ? withSeriesDimensions(s, nextDims) : s,
                      ),
                    )
                  }
                />
              )}
              {slots?.formulaBuilder?.(formulaSlotCtx)}
              {slots?.eventBandsToggle?.(eventBandsSlotCtx) ?? (
                <Button
                  size="xs"
                  variant="ghost"
                  aria-pressed={deskState.overlays.includes("outings")}
                  onClick={() => eventBandsSlotCtx.onToggleSource("outings")}
                >
                  Outings on timeline
                </Button>
              )}
            </Row>
          </Row>

          <Row justify="between" align="center" className="flex-wrap gap-2">
            <Row gap="xs" align="center" className="flex-wrap">
              <Picker
                mode="segmented"
                compact
                label="Desk layout"
                value={deskState.deskLayout}
                onValueChange={(val) => {
                  if (!val) return;
                  const nextDeskLayout = val as ExploreDeskLayout;
                  const nextPanels = resizeDeskPanels(
                    deskState.panels,
                    nextDeskLayout,
                    presets,
                  );
                  commitState({
                    ...deskState,
                    from: analyticsWindow.storedFrom,
                    to: dateTo,
                    deskLayout: nextDeskLayout,
                    panels: nextPanels,
                  });
                }}
                options={[...DESK_LAYOUT_OPTIONS]}
              />
              <Picker
                mode="segmented"
                compact
                label="Interval"
                value={activeGranularity}
                onValueChange={(val) => {
                  if (!val) return;
                  const nextG = val as PlotGranularity;
                  if (deskState.panels.length === 1) {
                    commitState({
                      ...deskState,
                      granularity: nextG,
                      panels: [{ ...activePanel, granularity: undefined }],
                    });
                  } else {
                    updatePanelAt(activePanelIndex, (p) => ({
                      ...p,
                      granularity: nextG,
                    }));
                  }
                }}
                options={(["day", "week", "month"] as const).map((g) => ({
                  value: g,
                  label: EXPLORE_GRANULARITY_LABELS[g],
                  disabledReason: granularityCompat.disabledReasons[g],
                }))}
              />
              <div className="w-[152px] sm:w-[132px]">
                <Picker
                  mode="choose"
                  options={COMPARE_OPTIONS.map((c) => ({
                    value: c.id,
                    label: c.label,
                    disabledReason: compareCompat.disabledReasons[c.id],
                  }))}
                  value={activeCompare}
                  onValueChange={(val) => {
                    const nextCompare = (val || "none") as PlotCompareMode;
                    if (deskState.panels.length === 1) {
                      updatePanelAt(
                        activePanelIndex,
                        (panel) => ({ ...panel, compare: undefined }),
                        { compare: nextCompare },
                      );
                    } else {
                      updatePanelAt(activePanelIndex, (p) => ({
                        ...p,
                        compare: nextCompare,
                      }));
                    }
                  }}
                  label="Comparison period"
                />
              </div>
              <div className="w-[152px] sm:w-[132px]">
                <Picker
                  mode="choose"
                  options={LAYOUT_OPTIONS.map((opt) => ({
                    value: opt.id,
                    label: opt.label,
                    disabledReason:
                      opt.id === "donut"
                        ? (donutReason ?? undefined)
                        : opt.id === "scatter"
                          ? scatterReason
                          : undefined,
                  }))}
                  value={activePanel.layout}
                  onValueChange={(val) =>
                    updatePanelAt(activePanelIndex, (p) => ({
                      ...p,
                      layout: (val || "auto") as PlotLayoutMode,
                    }))
                  }
                  label="Chart style"
                />
              </div>
            </Row>

            <Row gap="xs" align="center" className="flex-wrap">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={undoStack.length === 0}
                onClick={handleUndo}
                className="gap-1"
              >
                <UndoIcon className="size-3.5" aria-hidden="true" />
                <span>Undo</span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={resetToStarter}
                className="gap-1"
              >
                <ResetIcon className="size-3.5" aria-hidden="true" />
                <span>Reset to starter</span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={copyShareLink}
                className="gap-1"
              >
                {copiedLink ? (
                  <CheckIcon
                    className="size-3.5 text-positive"
                    aria-hidden="true"
                  />
                ) : (
                  <CopyIcon className="size-3.5" aria-hidden="true" />
                )}
                <span>{copiedLink ? "Link copied" : "Copy link"}</span>
              </Button>
            </Row>
          </Row>
        </div>

        <output className="text-sm text-warning-ink">{editNotice}</output>
        {/* Actionable URL repair notice */}
        {deskState.repairs.length > 0 && !repairsDismissed ? (
          <output className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-warning/40 bg-warning-surface px-3 py-2 text-xs text-warning-ink">
            <div className="flex min-w-0 items-center gap-2">
              <WarningIcon className="size-4 shrink-0" aria-hidden="true" />
              <span className="truncate">
                {deskState.repairs.map((r) => r.message).join(" ")}
              </span>
            </div>
            <Row gap="xs" align="center">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={resetToStarter}
              >
                Reset to starter
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setRepairsDismissed(true)}
              >
                Dismiss
              </Button>
            </Row>
          </output>
        ) : null}

        {/* Explicit applied report filters strip */}
        {deskState.filters.length > 0 ? (
          <Row
            gap="xs"
            align="center"
            className="flex-wrap rounded-control border border-hairline bg-sheet px-3 py-1.5"
          >
            <span className="inline-flex items-center gap-1 text-2xs font-medium text-muted-foreground">
              <FilterIcon className="size-3" aria-hidden="true" />
              Report filters
            </span>
            {deskState.filters.map((filter) => (
              <span
                key={filter.id}
                className="inline-flex h-6 items-center gap-1 rounded-chip border border-hairline bg-well px-2 text-xs text-foreground-strong"
              >
                <span>{filter.label}</span>
                <button
                  type="button"
                  onClick={() => removeFilter(filter.id)}
                  aria-label={`Remove filter ${filter.label}`}
                  className="inline-flex size-4 items-center justify-center rounded-chip text-muted-foreground hover:bg-sheet hover:text-destructive focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <CloseIcon className="size-2.5" aria-hidden="true" />
                </button>
              </span>
            ))}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={resetFilters}
              className="ms-auto"
            >
              Reset filters
            </Button>
          </Row>
        ) : null}

        {linkedReport()}
        <Suspense fallback={<Skeleton className="h-16" />}>
          {!slots?.formulaBuilder && (
            <FormulaWorkspace
              key={activePanel.id}
              metrics={metrics}
              series={activePanel.series}
              formulas={activePanel.formulas ?? []}
              starterId={activePanel.starterId}
              data={activePanelData}
              granularity={activeGranularity}
              onStarter={(starter) => {
                evidence.close();
                setSelection(null);
                updatePanelAt(
                  activePanelIndex,
                  () => ({
                    id: activePanel.id,
                    title: starter.title,
                    starterId: starter.id,
                    series: starter.series.map((s) =>
                      plotSeriesRequestSchema.parse(s),
                    ),
                    formulas: starter.formulas,
                    layout: starter.layout,
                    trendline: "none",
                    granularity:
                      deskState.deskLayout === "focus"
                        ? undefined
                        : starter.granularity,
                    compare:
                      deskState.deskLayout === "focus"
                        ? undefined
                        : starter.compare,
                  }),
                  deskState.deskLayout === "focus"
                    ? {
                        from: undefined,
                        to: undefined,
                        granularity: starter.granularity,
                        compare: starter.compare,
                        filters: [],
                      }
                    : undefined,
                );
              }}
              onChange={(formulas) =>
                updatePanelAt(
                  activePanelIndex,
                  (p) => ({ ...p, starterId: undefined, formulas }),
                  deskState.panels.length === 1 &&
                    !deskState.from &&
                    activePanel.starterId &&
                    initialPanelDays(deskState, activePanel, activePreset) !==
                      undefined
                    ? { from: dateFrom, to: dateTo }
                    : undefined,
                )
              }
              onInspect={(series, bucketIndex) => {
                if (!activePanelData) return;
                const buckets = activePanelData.buckets;
                inspectActive(
                  {
                    series,
                    buckets,
                    bucketIndex,
                    bucket:
                      bucketIndex === null
                        ? null
                        : (buckets[bucketIndex] ?? null),
                    value:
                      bucketIndex === null
                        ? series.total
                        : (series.values[bucketIndex] ?? null),
                  },
                  activePanelData,
                );
              }}
            />
          )}
          {slots?.eventBands?.(eventBandsSlotCtx) ??
            (deskState.overlays.includes("outings") && activePanelData && (
              <ExploreEventStrip
                data={activePanelData}
                member={activePanel.series[0]?.filters?.member}
              />
            ))}
        </Suspense>
        {inspectedPair && (
          <section
            className="flex flex-wrap items-center gap-2"
            aria-label="Paired observations"
          >
            {(
              [
                [
                  "x",
                  inspectedPair.xSeries,
                  inspectedPair.xBucket,
                  inspectedPair.xBucketIndex,
                ],
                [
                  "y",
                  inspectedPair.ySeries,
                  inspectedPair.yBucket,
                  inspectedPair.yBucketIndex,
                ],
              ] as const
            ).map(([key, series, bucket, bucketIndex]) => (
              <Button
                key={key}
                variant="outline"
                size="xs"
                onClick={() =>
                  evidence.inspect(
                    {
                      series,
                      bucket,
                      bucketIndex,
                      buckets: inspectedPair.source.buckets,
                      value: series.values[bucketIndex] ?? null,
                    },
                    inspectedPair.source,
                    { requests: inspectedPair.requests },
                  )
                }
              >
                {series.label} · {bucket.label}
              </Button>
            ))}
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setInspectedPair(null)}
            >
              Close pair
            </Button>
          </section>
        )}

        {/* Market desk main body: compact watchlist left, linked plot(s) right */}
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start">
          <ExploreWatchlist
            panels={deskState.panels}
            activePanelId={activePanel.id}
            activePanelData={activePanelData}
            sharedGranularity={deskState.granularity}
            unaffectedByPanelId={unaffectedByPanelId}
            presets={presets}
            metricById={metricById}
            domainStarters={domainStarters}
            catalogSpecTables={catalog.catalogSpecTables}
            onDisplayChange={(seriesDisplay) =>
              updatePanelAt(activePanelIndex, (p) => ({ ...p, seriesDisplay }))
            }
            onSelectPanel={(id) => setActivePanelId(id)}
            onSwapPanelWithMain={(panelIndex) =>
              commitState({
                ...deskState,
                panels: swapDeskPanels(deskState.panels, 0, panelIndex),
              })
            }
            onRemoveSeries={(seriesIdx) => {
              if (activePanel.series.length <= 1) return;
              updateActiveSeries(
                activePanel.series.filter((_, i) => i !== seriesIdx),
              );
            }}
            onUpdateSeriesDimensions={(seriesIdx, nextDims) =>
              updateActiveSeries(
                activePanel.series.map((s, i) =>
                  i === seriesIdx ? withSeriesDimensions(s, nextDims) : s,
                ),
              )
            }
            onUpdateCatalogSpec={(seriesIdx, next) =>
              updateActiveSeries(
                activePanel.series.map((s, i) => (i === seriesIdx ? next : s)),
              )
            }
            onApplyStarter={applyStarterToActive}
            onOpenAllStarters={() => setStarterPickerOpen(true)}
          />

          <div className="@container min-w-0 flex-1 space-y-3">
            <div
              className={cn(
                "grid grid-cols-1 items-start gap-3",
                evidenceColumns(deskState),
              )}
            >
              <div className="min-w-0">
                {deskState.deskLayout === "focus" ? (
                  renderPanelCard(deskState.panels[0]!, 0)
                ) : deskState.deskLayout === "pair" ? (
                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                    {deskState.panels
                      .slice(0, 2)
                      .map((p, i) => renderPanelCard(p, i))}
                  </div>
                ) : (
                  <Stack gap="sm">
                    {renderPanelCard(deskState.panels[0]!, 0)}
                    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                      {deskState.panels
                        .slice(1, 3)
                        .map((p, i) => renderPanelCard(p, i + 1))}
                    </div>
                  </Stack>
                )}
              </div>
              <div className="min-w-0">
                <ExploreInspector
                  view={deskState.view}
                  onViewChange={(view) => commitState({ ...deskState, view })}
                  panels={deskState.panels}
                  activePanel={activePanel}
                  dataByPanelId={dataByPanelId}
                  dateFrom={dateFrom}
                  dateTo={dateTo}
                  granularity={activeGranularity}
                  presets={presets}
                  metricById={metricById}
                  highlight={highlight}
                  filterPreview={filterPreview}
                  filters={deskState.filters}
                  onApplyHighlightFilter={applyHighlightFilter}
                  onClearHighlight={() => setSelection(null)}
                  onInspectHighlight={inspectHighlight}
                  onSelectSeriesRow={(series: PlotSeriesOut) => {
                    setHighlight(
                      buildHighlightFromTarget(
                        activePanel.id,
                        activePanel,
                        {
                          series,
                          bucket: null,
                          bucketIndex: null,
                          value: series.total,
                        },
                        metricById,
                        { effectiveSeries: activeResolution.effectiveSeries },
                      ),
                    );
                  }}
                  effectiveSeriesByPanelId={effectiveSeriesByPanelId}
                  pivotSlot={
                    slots?.pivotTable?.({
                      activePanel,
                      data: activePanelData,
                      isLoading: Boolean(activePanelQuery?.isLoading),
                      dateFrom,
                      dateTo,
                      granularity: activeGranularity,
                      filters: deskState.filters,
                      highlight,
                      onHighlight: setHighlight,
                      onInspect: (target, data) => inspectActive(target, data),
                    }) ??
                    (deskState.view === "pivot" && activePanelData ? (
                      <Suspense fallback={<Skeleton className="h-32" />}>
                        <ExactLedger
                          key={activePanel.id}
                          state={activePanel.ledger}
                          onStateChange={(ledger) =>
                            commitState(
                              {
                                ...deskState,
                                panels: deskState.panels.map((p) =>
                                  p.id === activePanel.id
                                    ? { ...p, ledger }
                                    : p,
                                ),
                              },
                              { replace: true, skipUndo: true },
                            )
                          }
                          input={{
                            dateFrom: activeResolution.effectiveDateFrom,
                            dateTo: activeResolution.effectiveDateTo,
                            granularity: activeGranularity,
                            compare: activeCompare,
                            series: activeResolution.effectiveSeries,
                            formulas: activePanel.formulas,
                            trimLeadingEmpty: activeUnbounded || undefined,
                          }}
                          data={activePanelData}
                          inspect={inspectActive}
                        />
                      </Suspense>
                    ) : null)
                  }
                />
              </div>
            </div>
            {deskState.shippingRows && (
              <Suspense
                fallback={<LoadingLine label="Loading shipment evidence…" />}
              >
                <ShipmentExploreEvidence
                  encoded={deskState.shippingRows}
                  onChange={(shippingRows) =>
                    commitState({ ...deskState, shippingRows })
                  }
                />
              </Suspense>
            )}
          </div>
        </div>
      </Stack>
    </PlotEvidenceInspector>
  );
}

/** Searchable starter library popover with domain tabs and unit/grouping hints. */
function StarterPicker({
  starters,
  activePresetId,
  open,
  onOpenChange,
  onApply,
}: {
  starters: readonly ExploreStarterItem[];
  activePresetId: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onApply: (preset: PlotPreset) => void;
}) {
  const [domain, setDomain] = useState<PlotDomain | "all">("all");
  const [query, setQuery] = useState("");

  const domains = useMemo(
    () => [...new Set(starters.map((s) => s.preset.domain))],
    [starters],
  );
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return starters.filter((item) => {
      if (domain !== "all" && item.preset.domain !== domain) return false;
      if (q && !item.searchText.includes(q)) return false;
      return true;
    });
  }, [domain, query, starters]);

  const active = starters.find((s) => s.preset.id === activePresetId);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger
        render={<Button size="sm" variant="outline" className="gap-1" />}
      >
        <span className="max-w-[14rem] truncate">
          {active ? active.preset.title : "Starter"}
        </span>
        <ChevronDownIcon className="size-3" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="w-[min(calc(100vw-2rem),28rem)] gap-0 overflow-hidden p-0"
      >
        <div className="border-b border-border px-3 py-2">
          <div className="relative">
            <SearchIcon
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search starters (delivery, spending, sleep…)"
              aria-label="Search starters"
              className="h-7 ps-8 text-xs"
            />
          </div>
        </div>
        <fieldset
          aria-label="Starter domain"
          className="flex flex-wrap gap-1 border-b border-border px-3 py-2"
        >
          {(["all", ...domains] as const).map((d) => (
            <button
              key={d}
              type="button"
              aria-pressed={domain === d}
              onClick={() => setDomain(d)}
              className={cn(
                "rounded-chip px-2 py-0.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                domain === d
                  ? "bg-foreground-strong text-background"
                  : "bg-well text-muted-foreground hover:text-foreground",
              )}
            >
              {d === "all" ? "All" : EXPLORE_DOMAIN_LABELS[d]}
            </button>
          ))}
        </fieldset>
        <ul className="max-h-[min(60vh,24rem)] overflow-y-auto p-1">
          {visible.length === 0 ? (
            <li className="py-6 text-center text-xs text-muted-foreground">
              No starters match “{query.trim()}”.
            </li>
          ) : (
            visible.map((item) => {
              const DomainIcon = PLOT_DOMAIN_ICONS[item.preset.domain];
              const selected = item.preset.id === activePresetId;
              return (
                <li key={item.preset.id}>
                  <button
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      onApply(item.preset);
                      onOpenChange(false);
                    }}
                    className={cn(
                      "flex w-full items-start gap-2 rounded-control px-2 py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                      selected ? "bg-well" : "hover:bg-well",
                    )}
                  >
                    <DomainIcon
                      className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium text-foreground-strong">
                        {item.preset.title}
                      </span>
                      <span className="block truncate text-2xs text-muted-foreground">
                        {item.preset.subtitle}
                      </span>
                      {item.unitSummary || item.groupingSummary ? (
                        <span className="mt-0.5 block truncate text-2xs text-muted-foreground">
                          {[item.unitSummary, item.groupingSummary]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      ) : null}
                    </span>
                    {selected ? (
                      <CheckIcon
                        className="mt-0.5 size-3.5 shrink-0 text-link"
                        weight="bold"
                        aria-hidden="true"
                      />
                    ) : null}
                  </button>
                </li>
              );
            })
          )}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

/** Break down popover for the active panel's primary measure (1..3 ordered dimensions). */
function BreakdownPicker({
  request,
  desc,
  onChange,
}: {
  request: PlotSeriesRequest;
  desc: PlotMetricDescriptor | undefined;
  onChange: (nextDimensions: PlotGroupBy[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const supported = desc?.supportedGroupBys ?? [];
  const current = getSeriesDimensions(request);
  if (supported.includes("catalogSpec")) return null;

  if (supported.length === 0) {
    return (
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled
        title="This measure has no breakdown dimensions"
      >
        <span>Break down</span>
      </Button>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button size="sm" variant="outline" className="gap-1" />}
      >
        <span>
          {current.length === 0
            ? "Break down"
            : `by ${current.map((d) => EXPLORE_GROUP_BY_LABELS[d]).join(" › ")}`}
        </span>
        <ChevronDownIcon className="size-3" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="w-[min(calc(100vw-2rem),18rem)] p-2"
      >
        <div className="mb-1.5 flex items-center justify-between">
          <span className="text-xs font-medium text-foreground-strong">
            Dimensions ({current.length}/{MAX_DIMENSIONS})
          </span>
          {current.length > 0 ? (
            <button
              type="button"
              onClick={() => onChange([])}
              className="text-2xs text-muted-foreground hover:text-foreground"
            >
              Clear
            </button>
          ) : null}
        </div>
        <ul className="space-y-1">
          {supported.map((dim) => {
            const position = current.indexOf(dim);
            const selected = position >= 0;
            const atLimit = !selected && current.length >= MAX_DIMENSIONS;
            return (
              <li key={dim}>
                <button
                  type="button"
                  disabled={atLimit}
                  aria-pressed={selected}
                  onClick={() => {
                    if (selected) {
                      onChange(current.filter((d) => d !== dim));
                    } else if (current.length < MAX_DIMENSIONS) {
                      onChange([...current, dim]);
                    }
                  }}
                  className={cn(
                    "flex w-full items-center justify-between rounded-control px-2 py-1 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                    selected
                      ? "bg-well font-medium text-foreground-strong"
                      : "text-foreground hover:bg-well/70",
                    atLimit ? "cursor-not-allowed opacity-50" : "",
                  )}
                >
                  <span>{EXPLORE_GROUP_BY_LABELS[dim]}</span>
                  {selected ? (
                    <Badge variant="secondary" size="xs">
                      {position + 1}
                    </Badge>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

/** `+ Add measure`: searchable roster with units, aggregation, and interval-compatibility remedies. */
function MeasurePicker({
  metrics,
  activePanel,
  panelGranularity,
  metricById,
  onToggle,
  onSwitchGranularityAndAdd,
  onOpenSeparatePanel,
}: {
  metrics: readonly PlotMetricDescriptor[];
  activePanel: ExplorePanelState;
  panelGranularity: PlotGranularity;
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>;
  onToggle: (metric: PlotMetricDescriptor) => void;
  onSwitchGranularityAndAdd: (
    metric: PlotMetricDescriptor,
    nextGranularity: PlotGranularity,
  ) => void;
  onOpenSeparatePanel?: (metric: PlotMetricDescriptor) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const activeMetricIds = useMemo(
    () => new Set<PlotMetricId>(activePanel.series.map((s) => s.metric)),
    [activePanel.series],
  );

  const sections = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = metrics.filter(
      (m) =>
        !q ||
        `${m.label} ${m.shortLabel} ${EXPLORE_DOMAIN_LABELS[m.domain]} ${plotUnitLabel(m.unit)} ${formatMetricMeta(m)}`
          .toLowerCase()
          .includes(q),
    );
    const byDomain = (list: readonly PlotMetricDescriptor[]) => {
      const map = new Map<PlotDomain, PlotMetricDescriptor[]>();
      for (const m of list) {
        const bucket = map.get(m.domain) ?? [];
        bucket.push(m);
        map.set(m.domain, bucket);
      }
      return [...map.entries()];
    };
    return [
      {
        id: "providers",
        title: "Domain providers",
        hint: "Money, health, coaching, shipments, and AI usage",
        groups: byDomain(matches.filter((m) => m.source !== "entity")),
      },
      {
        id: "entity",
        title: "Entity measures",
        hint: "Counts declared on records",
        groups: byDomain(matches.filter((m) => m.source === "entity")),
      },
    ].filter((section) => section.groups.length > 0);
  }, [metrics, query]);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger
        render={<Button size="sm" variant="outline" className="gap-1" />}
      >
        <AddIcon className="size-3.5" aria-hidden="true" />
        <span>Add measure</span>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="w-[min(calc(100vw-2rem),48rem)] gap-0 overflow-hidden p-0"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
          <div className="relative min-w-0 flex-1 basis-48 sm:max-w-80">
            <SearchIcon
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find a measure (delivery, sleep, spend…)"
              aria-label="Find a measure"
              className="h-7 ps-8 text-xs"
            />
          </div>
          <span className="font-mono text-2xs text-muted-foreground tabular-nums">
            {activePanel.series.length} of {MAX_SERIES} selected
          </span>
        </div>

        <div className="max-h-[min(60vh,28rem)] space-y-4 overflow-y-auto p-3">
          {sections.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              No measures match “{query.trim()}”.
            </p>
          ) : (
            sections.map((section) => (
              <section key={section.id} aria-label={section.title}>
                <div className="mb-2 flex items-baseline justify-between gap-2 border-b border-hairline pb-1">
                  <h3 className="text-xs font-semibold text-foreground-strong">
                    {section.title}
                  </h3>
                  <span className="text-2xs text-muted-foreground">
                    {section.hint}
                  </span>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {section.groups.map(([domain, list]) => {
                    const DomainIcon = PLOT_DOMAIN_ICONS[domain];
                    return (
                      <div key={domain} className="space-y-1">
                        <div className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                          <DomainIcon className="size-3" aria-hidden="true" />
                          <span>{EXPLORE_DOMAIN_LABELS[domain]}</span>
                        </div>
                        <ul className="space-y-1">
                          {list.map((m) => {
                            const selected = activeMetricIds.has(m.id);
                            const check = checkMeasureAddition(
                              activePanel,
                              m,
                              panelGranularity,
                              metricById,
                            );
                            const MetricIcon = PLOT_METRIC_ICONS[m.id];

                            if (!selected && !check.ok) {
                              return (
                                <li
                                  key={m.id}
                                  className="rounded-control border border-hairline bg-well/40 p-1.5"
                                >
                                  <div className="flex items-center justify-between gap-1 text-xs">
                                    <span className="flex min-w-0 items-center gap-1 font-medium text-foreground">
                                      <MetricIcon
                                        className="size-3 shrink-0 text-muted-foreground"
                                        aria-hidden="true"
                                      />
                                      <span className="truncate">
                                        {m.shortLabel}
                                      </span>
                                    </span>
                                    <span className="shrink-0 text-2xs text-muted-foreground">
                                      {formatMetricMeta(m)}
                                    </span>
                                  </div>
                                  <p className="mt-0.5 text-2xs text-muted-foreground">
                                    {check.reason}
                                  </p>
                                  <div className="mt-1 flex flex-wrap gap-1">
                                    {check.suggestedGranularity ? (
                                      <Button
                                        type="button"
                                        size="xs"
                                        variant="outline"
                                        onClick={() => {
                                          onSwitchGranularityAndAdd(
                                            m,
                                            check.suggestedGranularity!,
                                          );
                                          setOpen(false);
                                        }}
                                      >
                                        Switch to{" "}
                                        {
                                          EXPLORE_GRANULARITY_LABELS[
                                            check.suggestedGranularity
                                          ]
                                        }
                                      </Button>
                                    ) : null}
                                    {check.canOpenSeparatePanel &&
                                    onOpenSeparatePanel ? (
                                      <Button
                                        type="button"
                                        size="xs"
                                        variant="ghost"
                                        onClick={() => {
                                          onOpenSeparatePanel(m);
                                          setOpen(false);
                                        }}
                                      >
                                        Separate panel
                                      </Button>
                                    ) : null}
                                  </div>
                                </li>
                              );
                            }

                            return (
                              <li key={m.id}>
                                <button
                                  type="button"
                                  aria-pressed={selected}
                                  onClick={() => onToggle(m)}
                                  className={cn(
                                    "flex w-full items-center justify-between gap-1.5 rounded-control px-2 py-1 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                                    selected
                                      ? "bg-well font-medium text-foreground-strong"
                                      : "text-foreground hover:bg-well/70",
                                  )}
                                >
                                  <span className="flex min-w-0 items-center gap-1.5">
                                    <MetricIcon
                                      className="size-3 shrink-0 text-muted-foreground"
                                      aria-hidden="true"
                                    />
                                    <span className="truncate">
                                      {m.shortLabel}
                                    </span>
                                  </span>
                                  <span className="flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
                                    <span>{formatMetricMeta(m)}</span>
                                    {selected ? (
                                      <CheckIcon
                                        className="size-3 text-link"
                                        weight="bold"
                                        aria-hidden="true"
                                      />
                                    ) : null}
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ExactLedger({
  state,
  onStateChange,
  input,
  data,
  inspect,
}: {
  state: ExploreSearch["ledger"];
  onStateChange: (next: NonNullable<ExploreSearch["ledger"]>) => void;
  input: PlotQueryInput;
  data: PlotQueryOutput;
  inspect: (target: PlotInspectTarget, data: PlotQueryOutput) => void;
}) {
  const grouped = input.series.some(
    (request) => request.groupBy || request.dimensions?.length,
  );
  const exact = useQuery({
    ...plot.query.queryOptions({ ...input, exactPivot: true }),
    enabled: grouped,
  });
  if (grouped && exact.error)
    return <QueryErrorSheet label="Full pivot" error={exact.error} />;
  const rows = grouped ? exact.data : data;
  if (!rows) return <Skeleton className="h-32" />;
  return (
    <PlotLedger
      state={state}
      onStateChange={(next) =>
        onStateChange({ ...next, expandedKeys: [...next.expandedKeys] })
      }
      data={rows}
      onInspect={(target) => inspect(target, rows)}
    />
  );
}

/** Which date each measure counts by, so activity never passes for delivery. */
function panelDateBases(
  panel: ExplorePanelState,
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
) {
  const labels = panel.series.map(
    ({ metric }) =>
      EXPLORE_DATE_BASIS_LABELS[
        metricDateBasis(metricById.get(metric) ?? metric)
      ],
  );
  return [...new Set(labels)].join(", ");
}

/** One report reads beside its evidence; several, or a pivot, need the width. */
function evidenceColumns({ deskLayout, view }: ExploreDeskState) {
  return deskLayout === "focus" && view !== "pivot"
    ? "@4xl:grid-cols-[minmax(0,6fr)_minmax(24rem,5fr)]"
    : undefined;
}

function initialPanelDays(
  desk: ExploreDeskState,
  panel: ExplorePanelState,
  preset: PlotPreset | undefined,
) {
  if (desk.panels.length > 1) return undefined;
  return panel.starterId
    ? PLOT_FORMULA_STARTER_BY_ID.get(panel.starterId)?.defaultDays
    : preset?.defaultDays;
}

function PanelScope({
  resolution,
  metrics,
}: {
  resolution: ReturnType<typeof evaluatePanelFilters>;
  metrics: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>;
}) {
  if (!resolution.effectiveSeries.length)
    return (
      <p role="alert">
        No valid measures. Repair the link or choose a starter.
      </p>
    );
  if (
    !resolution.conflicts.length &&
    !resolution.partiallyAppliedFilters.length
  )
    return null;
  return (
    <output className="block text-xs text-warning-ink">
      {resolution.conflicts.map(({ filter, reason }) => (
        <span className="block" key={filter.id}>
          {filter.label} · {reason}
        </span>
      ))}
      {resolution.seriesStatus
        .filter(
          (item) =>
            item.unaffectedFilterIds.length || item.conflictingFilterIds.length,
        )
        .map((item) => (
          <span className="block" key={item.seriesKey}>
            {metrics.get(item.metric)?.label ?? item.metric} · Some report
            filters do not apply
          </span>
        ))}
    </output>
  );
}

function useRelationshipMembers(
  catalog: PlotCatalogOutput,
  deskState: ExploreDeskState,
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
) {
  const memberStatus = useQuery({
    ...health.status.queryOptions({}),
    enabled:
      catalog.healthAuthorized &&
      deskState.panels.some(
        (panel) =>
          panel.layout === "scatter" &&
          panel.series.some((req) =>
            metricById.get(req.metric)?.supportedFilters.includes("member"),
          ),
      ),
  });
  const members = memberStatus.data?.members;
  const memberLabels = useMemo(
    () =>
      Object.fromEntries(
        (members ?? []).map((member) => [member.id, member.name]),
      ),
    [members],
  );
  return { memberStatus, members, memberLabels };
}
