import {
  PLOT_FORMULA_STARTER_BY_ID,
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
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";

import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { copyText } from "~/lib/clipboard";
import { SeriesCursorProvider } from "~/ui/data-ink/series-cursor";
import {
  GroupedCatalogGrid,
  type GroupedCatalogSection,
} from "~/ui/data-ink/table/grouped-catalog-grid";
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
import { InlineLoadFailure, QueryError } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { LoadingLine } from "~/ui/primitives/loading-line";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Skeleton } from "~/ui/primitives/skeleton";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { AnalyticsRangeControls } from "./analytics-chrome";
import { ExploreInspector } from "./explore-inspector";
import { panelFromStarter, validateReportFilterAddition } from "./explore-link";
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
import {
  isHealthPlotReport,
  reportIdSchema,
  reportTitles,
} from "./plot-report-state";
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
    return <QueryError query={catalog} title="chart catalog" />;
  if (!catalog.data) return <Skeleton className="h-64 w-full" />;
  return <ResolvedWorkbench {...props} catalog={catalog.data} />;
}
function panelIsUnbounded(
  all: boolean,
  resolution: ReturnType<typeof evaluatePanelFilters>,
) {
  return all && !resolution.appliedFilters.some((filter) => filter.dateSpan);
}

function resolveDonutUnavailableReason(
  activePanelData: PlotQueryOutput | undefined,
  activePanel: ExplorePanelState,
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
): string | null {
  if (activePanelData) {
    return shareLayoutUnavailableReason(activePanelData.series);
  }
  if (activePanel.series.length !== 1) {
    return "Shares need a single measure split into parts";
  }
  return metricById.get(activePanel.series[0]!.metric)?.additive === false
    ? "These values do not add up to a whole (averages or percentiles)"
    : null;
}

type InspectedRelationshipPair =
  import("./plot-relationship").PlotRelationshipPairInspection & {
    source: PlotQueryOutput;
    requests: readonly PlotSeriesRequest[];
  };

function useExplorePanelQueries(
  deskState: ExploreDeskState,
  panelResolutions: readonly ReturnType<typeof evaluatePanelFilters>[],
  isAllTime: boolean,
) {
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
  return { panelInputs, panelQueries };
}

function ExplorePanelHeaderControls({
  panel,
  index,
  deskState,
  resolution,
  isMulti,
  panelHeaderExtra,
  onCommitState,
}: {
  panel: ExplorePanelState;
  index: number;
  deskState: ExploreDeskState;
  resolution: ReturnType<typeof evaluatePanelFilters>;
  isMulti: boolean;
  panelHeaderExtra: React.ReactNode;
  onCommitState: (next: ExploreDeskState) => void;
}) {
  const unaffectedCount = resolution.unaffectedFilters.length;
  return (
    <Row gap="xs" align="center" className="flex-wrap">
      {unaffectedCount > 0 ? (
        <Badge
          variant="outline"
          size="xs"
          title={`Not filtered by: ${resolution.unaffectedFilters.map((f) => f.label).join(", ")}`}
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
            onCommitState({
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
          <span>{deskState.deskLayout === "pair" ? "Swap" : "Make main"}</span>
        </Button>
      ) : null}
      {panelHeaderExtra}
    </Row>
  );
}

function resolveExplorePanelHeight(
  deskLayout: ExploreDeskState["deskLayout"],
  index: number,
): number {
  if (deskLayout === "focus") return 380;
  if (index === 0 && deskLayout === "main-2") return 340;
  return 290;
}

function buildExplorePanelCanvasProps(input: {
  panel: ExplorePanelState;
  index: number;
  deskState: ExploreDeskState;
  data: PlotQueryOutput;
  resolution: ReturnType<typeof evaluatePanelFilters>;
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>;
  highlight: ExploreHighlight | null;
  memberStatus: ReturnType<typeof useRelationshipMembers>["memberStatus"];
  members: ReturnType<typeof useRelationshipMembers>["members"];
  memberLabels: ReturnType<typeof useRelationshipMembers>["memberLabels"];
  storedFrom: string | undefined;
  dateTo: string;
  displayedDateFrom: string;
  displayedDateTo: string;
  panelGranularity: PlotGranularity;
  title: string;
  headerControls: React.ReactNode;
  onUpdatePanelAt: (
    idx: number,
    updater: (p: ExplorePanelState) => ExplorePanelState,
    deskOverrides?: Partial<ExploreDeskState>,
  ) => void;
  onBrushWindow: (start: PlotBucket, end: PlotBucket) => void;
  onInspectPair: (pair: InspectedRelationshipPair) => void;
  onSeriesClick: (target: PlotInspectTarget) => void;
  onInspect: (
    target: PlotInspectTarget,
    data: PlotQueryOutput,
    requests: readonly PlotSeriesRequest[] | undefined,
  ) => void;
}): PlotCanvasProps {
  const {
    panel,
    index,
    deskState,
    data,
    resolution,
    metricById,
    highlight,
    memberStatus,
    members,
    memberLabels,
    storedFrom,
    dateTo,
    displayedDateFrom,
    displayedDateTo,
    panelGranularity,
    title,
    headerControls,
    onUpdatePanelAt,
    onBrushWindow,
    onInspectPair,
    onSeriesClick,
    onInspect,
  } = input;
  const hasMemberFilter = deskState.filters.some(
    (f) => f.filterKey === "member" || f.filterKey === "ledgerPartyId",
  );
  const compareSuffix = data.compareRange
    ? ` · vs ${formatHumanDateRange(data.compareRange.dateFrom, data.compareRange.dateTo)}`
    : "";
  const chooseMember = (value: string, requestIds: readonly string[]) => {
    const member = members?.find((candidate) => candidate.id === value);
    if (!member) return;
    onUpdatePanelAt(
      index,
      (p) => ({
        ...p,
        presetId: undefined,
        starterId: undefined,
        formulas: undefined,
        series: p.series.map((req, i) =>
          requestIds.includes(req.seriesKey ?? "s" + i)
            ? {
                ...req,
                filters: { ...req.filters, member: member.id },
              }
            : req,
        ),
      }),
      { from: storedFrom, to: dateTo },
    );
  };
  return {
    data,
    layout: panel.layout,
    breakdownMode: panel.breakdown ?? "amount",
    onBreakdownModeChange: (breakdown) =>
      onUpdatePanelAt(index, (p) => ({ ...p, breakdown })),
    onBrushRange: onBrushWindow,
    highlight,
    highlightPanelId: panel.id,
    scaleMode: panel.scaleMode,
    onScaleModeChange: (scaleMode) =>
      onUpdatePanelAt(index, (p) => ({ ...p, scaleMode })),
    gapMode: panel.gapMode,
    onGapModeChange: (gapMode) =>
      onUpdatePanelAt(index, (p) => ({ ...p, gapMode })),
    seriesDisplay: panel.seriesDisplay,
    relationshipContext: {
      defaultMember: memberStatus.data?.member,
      memberLabels,
      onChooseMember: hasMemberFilter ? undefined : chooseMember,
      requests: resolution.effectiveSeries,
    },
    relationship: panel.relationship,
    onRelationshipChange: (relationship) =>
      onUpdatePanelAt(index, (p) => ({ ...p, relationship })),
    onInspectPair: (pair) =>
      onInspectPair({
        ...pair,
        source: data,
        requests: resolution.effectiveSeries,
      }),
    trendline: panel.trendline,
    onTrendlineChange: (next) =>
      onUpdatePanelAt(index, (p) => ({ ...p, trendline: next })),
    title,
    subtitle: `${formatHumanDateRange(displayedDateFrom, displayedDateTo)} · ${panelDateBases(panel, metricById)} · ${EXPLORE_GRANULARITY_LABELS[panelGranularity]} buckets${compareSuffix}`,
    height: resolveExplorePanelHeight(deskState.deskLayout, index),
    showNetLine: panel.series.some(
      (s) =>
        getSeriesDimensions(s).length > 0 &&
        metricById.get(s.metric)?.unit === "currency_cents",
    ),
    onSeriesClick,
    onInspect: (target) => onInspect(target, data, resolution.effectiveSeries),
    headerControls,
    csvFilename: `cubby-explore-${panel.id}-${displayedDateFrom}-${displayedDateTo}.csv`,
  };
}

function ExplorePanelBody({
  title,
  query,
  canvasProps,
  localPeriods,
  chart,
}: {
  title: string;
  query: ReturnType<typeof useExplorePanelQueries>["panelQueries"][number];
  canvasProps: PlotCanvasProps | null;
  localPeriods: readonly string[];
  chart: React.ReactNode;
}) {
  if (query.isLoading && !query.data) {
    return <Skeleton className="h-[360px] w-full rounded-sheet" />;
  }
  if (query.error) {
    return (
      <InlineLoadFailure
        title={title}
        error={query.error}
        isRetrying={"isFetching" in query && Boolean(query.isFetching)}
        onRetry={"refetch" in query ? () => void query.refetch() : undefined}
      />
    );
  }
  if (!query.data || !canvasProps) return null;
  return (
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
  );
}

function ExplorePanelCard({
  panel,
  index,
  deskState,
  activePanelId,
  query,
  resolution,
  isAllTime,
  presets,
  metricById,
  highlight,
  slots,
  renderCanvas,
  memberStatus,
  members,
  memberLabels,
  storedFrom,
  dateTo,
  onSetActivePanelId,
  onSetHighlight,
  onClearHighlight,
  onInspect,
  onCommitState,
  onUpdatePanelAt,
  onBrushWindow,
  onInspectPair,
  onResetToStarter,
}: {
  panel: ExplorePanelState;
  index: number;
  deskState: ExploreDeskState;
  activePanelId: string;
  query: ReturnType<typeof useExplorePanelQueries>["panelQueries"][number];
  resolution: ReturnType<typeof evaluatePanelFilters>;
  isAllTime: boolean;
  presets: readonly PlotPreset[];
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>;
  highlight: ExploreHighlight | null;
  slots: ExploreWorkbenchProps["slots"];
  renderCanvas: ExploreWorkbenchProps["renderCanvas"];
  memberStatus: ReturnType<typeof useRelationshipMembers>["memberStatus"];
  members: ReturnType<typeof useRelationshipMembers>["members"];
  memberLabels: ReturnType<typeof useRelationshipMembers>["memberLabels"];
  storedFrom: string | undefined;
  dateTo: string;
  onSetActivePanelId: (id: string) => void;
  onSetHighlight: (next: ExploreHighlight | null) => void;
  onClearHighlight: () => void;
  onInspect: (
    target: PlotInspectTarget,
    data: PlotQueryOutput,
    requests: readonly PlotSeriesRequest[] | undefined,
  ) => void;
  onCommitState: (next: ExploreDeskState) => void;
  onUpdatePanelAt: (
    idx: number,
    updater: (p: ExplorePanelState) => ExplorePanelState,
    deskOverrides?: Partial<ExploreDeskState>,
  ) => void;
  onBrushWindow: (start: PlotBucket, end: PlotBucket) => void;
  onInspectPair: (pair: InspectedRelationshipPair) => void;
  onResetToStarter: () => void;
}) {
  const isActive = panel.id === activePanelId;
  const panelGranularity = panel.granularity ?? deskState.granularity;
  const displayedDateFrom =
    (isAllTime ? query.data?.dateFrom : undefined) ??
    resolution.effectiveDateFrom;
  const displayedDateTo = query.data?.dateTo ?? resolution.effectiveDateTo;
  const title = panelDisplayTitle(panel, presets, metricById);
  const isMulti = deskState.panels.length > 1;

  const handlePanelSeriesClick = (target: PlotInspectTarget) => {
    onSetActivePanelId(panel.id);
    const nextHighlight = buildHighlightFromTarget(
      panel.id,
      panel,
      target,
      metricById,
      { effectiveSeries: resolution.effectiveSeries },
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
      onInspect(target, query.data, resolution.effectiveSeries);
      return;
    }
    onSetHighlight(nextHighlight);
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
    <ExplorePanelHeaderControls
      panel={panel}
      index={index}
      deskState={deskState}
      resolution={resolution}
      isMulti={isMulti}
      panelHeaderExtra={panelHeaderExtra}
      onCommitState={onCommitState}
    />
  );

  const localPeriods = query.data?.buckets.map((b) => b.key) ?? [];
  const canvasProps: PlotCanvasProps | null = query.data
    ? buildExplorePanelCanvasProps({
        panel,
        index,
        deskState,
        data: query.data,
        resolution,
        metricById,
        highlight,
        memberStatus,
        members,
        memberLabels,
        storedFrom,
        dateTo,
        displayedDateFrom,
        displayedDateTo,
        panelGranularity,
        title,
        headerControls,
        onUpdatePanelAt,
        onBrushWindow,
        onInspectPair,
        onSeriesClick: handlePanelSeriesClick,
        onInspect,
      })
    : null;

  const chart =
    canvasProps &&
    (renderCanvas ? (
      renderCanvas(canvasProps)
    ) : (
      <PlotFacets
        canvas={canvasProps}
        state={panel.facets}
        onChange={(facets) => onUpdatePanelAt(index, (p) => ({ ...p, facets }))}
      />
    ));

  return (
    <section
      aria-label={title}
      onKeyDownCapture={(event) => {
        if (event.key === "Escape" && highlight) onClearHighlight();
      }}
      onFocusCapture={() => {
        if (isMulti && !isActive) onSetActivePanelId(panel.id);
      }}
      className={cn(
        "min-w-0 rounded-sheet",
        isMulti && isActive ? "ring-1 ring-foreground-strong/25" : "",
      )}
    >
      <PanelScope
        resolution={resolution}
        metrics={metricById}
        onResetToStarter={onResetToStarter}
      />
      <ExplorePanelBody
        title={title}
        query={query}
        canvasProps={canvasProps}
        localPeriods={localPeriods}
        chart={chart}
      />
    </section>
  );
}

function ExploreLinkedReportSection({
  deskState,
  activePanel,
  healthAuthorized,
  highlight,
  dateFrom,
  dateTo,
  onClearHighlight,
  onCommitState,
}: {
  deskState: ExploreDeskState;
  activePanel: ExplorePanelState;
  healthAuthorized: boolean;
  highlight: ExploreHighlight | null;
  dateFrom: string;
  dateTo: string;
  onClearHighlight: () => void;
  onCommitState: (next: ExploreDeskState) => void;
}) {
  return (
    <>
      <Row className="flex-wrap" gap="xs">
        <Picker
          mode="choose"
          label="Linked report"
          value={deskState.report?.id ?? "none"}
          options={[
            { value: "none", label: "Add report" },
            ...reportIdSchema.options
              .filter((id) => healthAuthorized || !isHealthPlotReport(id))
              .map((id) => ({ value: id, label: reportTitles[id] })),
          ]}
          onValueChange={(value) => {
            const parsed = reportIdSchema.safeParse(value);
            onCommitState({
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
            onClick={() => onCommitState({ ...deskState, report: undefined })}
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
            onClearHighlight={onClearHighlight}
            dateFrom={dateFrom}
            dateTo={dateTo}
            onChange={(report) => onCommitState({ ...deskState, report })}
          />
        )}
      </Suspense>
    </>
  );
}

function ExploreDeskToolbar({
  deskState,
  activePanel,
  activePanelIndex,
  activeGranularity,
  activeCompare,
  analyticsWindow,
  dateTo,
  presets,
  metrics,
  metricById,
  allStarters,
  primarySeriesRequest,
  primarySeriesDesc,
  granularityCompat,
  compareCompat,
  donutReason,
  scatterReason,
  preBrush,
  starterPickerOpen,
  setStarterPickerOpen,
  undoCount,
  copiedLink,
  slots,
  formulaSlotCtx,
  eventBandsSlotCtx,
  onResetBrushWindow,
  onApplyStarter,
  onUpdateActiveSeries,
  onAddMetricToActivePanel,
  onAddMeasureInSeparatePanel,
  onCommitState,
  onUpdatePanelAt,
  onUndo,
  onResetToStarter,
  onCopyShareLink,
}: {
  deskState: ExploreDeskState;
  activePanel: ExplorePanelState;
  activePanelIndex: number;
  activeGranularity: PlotGranularity;
  activeCompare: PlotCompareMode;
  analyticsWindow: ReturnType<typeof useAnalyticsWindow>;
  dateTo: string;
  presets: readonly PlotPreset[];
  metrics: readonly PlotMetricDescriptor[];
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>;
  allStarters: readonly ExploreStarterItem[];
  primarySeriesRequest: PlotSeriesRequest | undefined;
  primarySeriesDesc: PlotMetricDescriptor | undefined;
  granularityCompat: ReturnType<typeof compatibleGranularities>;
  compareCompat: ReturnType<typeof compatibleCompareModes>;
  donutReason: string | null;
  scatterReason: string | undefined;
  preBrush: { from?: string; to?: string } | null;
  starterPickerOpen: boolean;
  setStarterPickerOpen: (open: boolean) => void;
  undoCount: number;
  copiedLink: boolean;
  slots: ExploreWorkbenchProps["slots"];
  formulaSlotCtx: Parameters<
    NonNullable<NonNullable<ExploreWorkbenchProps["slots"]>["formulaBuilder"]>
  >[0];
  eventBandsSlotCtx: Parameters<
    NonNullable<NonNullable<ExploreWorkbenchProps["slots"]>["eventBandsToggle"]>
  >[0];
  onResetBrushWindow: () => void;
  onApplyStarter: (preset: PlotPreset) => void;
  onUpdateActiveSeries: (
    nextSeries: PlotSeriesRequest[],
    nextGranularity?: PlotGranularity,
  ) => void;
  onAddMetricToActivePanel: (
    metric: PlotMetricDescriptor,
    nextGranularity?: PlotGranularity,
  ) => void;
  onAddMeasureInSeparatePanel: (metric: PlotMetricDescriptor) => void;
  onCommitState: (next: ExploreDeskState) => void;
  onUpdatePanelAt: (
    idx: number,
    updater: (p: ExplorePanelState) => ExplorePanelState,
    deskOverrides?: Partial<ExploreDeskState>,
  ) => void;
  onUndo: () => void;
  onResetToStarter: () => void;
  onCopyShareLink: () => void;
}) {
  return (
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
              onClick={onResetBrushWindow}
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
            onApply={onApplyStarter}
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
                onUpdateActiveSeries(
                  activePanel.series.filter((_, i) => i !== existingIdx),
                );
                return;
              }
              onAddMetricToActivePanel(metric);
            }}
            onSwitchGranularityAndAdd={onAddMetricToActivePanel}
            onOpenSeparatePanel={
              deskState.panels.length < 3
                ? onAddMeasureInSeparatePanel
                : undefined
            }
          />
          {primarySeriesRequest && (
            <BreakdownPicker
              request={primarySeriesRequest}
              desc={primarySeriesDesc}
              onChange={(nextDims) =>
                onUpdateActiveSeries(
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
              onCommitState({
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
                onCommitState({
                  ...deskState,
                  granularity: nextG,
                  panels: [{ ...activePanel, granularity: undefined }],
                });
              } else {
                onUpdatePanelAt(activePanelIndex, (p) => ({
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
                  onUpdatePanelAt(
                    activePanelIndex,
                    (panel) => ({ ...panel, compare: undefined }),
                    { compare: nextCompare },
                  );
                } else {
                  onUpdatePanelAt(activePanelIndex, (p) => ({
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
                onUpdatePanelAt(activePanelIndex, (p) => ({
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
            disabled={undoCount === 0}
            onClick={onUndo}
            className="gap-1"
          >
            <UndoIcon className="size-3.5" aria-hidden="true" />
            <span>Undo</span>
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={onResetToStarter}
            className="gap-1"
          >
            <ResetIcon className="size-3.5" aria-hidden="true" />
            <span>Reset to starter</span>
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onCopyShareLink}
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
  );
}

function ExploreStatusBanners({
  editNotice,
  repairs,
  repairsDismissed,
  filters,
  onResetToStarter,
  onDismissRepairs,
  onRemoveFilter,
  onResetFilters,
}: {
  editNotice: string;
  repairs: ExploreDeskState["repairs"];
  repairsDismissed: boolean;
  filters: ExploreDeskState["filters"];
  onResetToStarter: () => void;
  onDismissRepairs: () => void;
  onRemoveFilter: (id: string) => void;
  onResetFilters: () => void;
}) {
  return (
    <>
      <output className={editNotice ? "text-sm text-warning-ink" : "sr-only"}>
        {editNotice}
      </output>
      {repairs.length > 0 && !repairsDismissed ? (
        <output className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-warning/40 bg-warning-surface px-3 py-2 text-xs text-warning-ink">
          <div className="flex min-w-0 flex-1 basis-56 items-start gap-2">
            <WarningIcon
              className="mt-0.5 size-4 shrink-0"
              aria-hidden="true"
            />
            <span className="min-w-0 break-words">
              {repairs.map((r) => r.message).join(" ")}
            </span>
          </div>
          <Row gap="xs" align="center">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={onResetToStarter}
            >
              Reset to starter
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={onDismissRepairs}
            >
              Dismiss
            </Button>
          </Row>
        </output>
      ) : null}

      {filters.length > 0 ? (
        <Row
          gap="xs"
          align="center"
          className="flex-wrap rounded-control border border-hairline bg-sheet px-3 py-1.5"
        >
          <span className="inline-flex items-center gap-1 text-2xs font-medium text-muted-foreground">
            <FilterIcon className="size-3" aria-hidden="true" />
            Report filters
          </span>
          {filters.map((filter) => (
            <span
              key={filter.id}
              className="inline-flex min-h-6 items-center gap-1 rounded-chip border border-hairline bg-well ps-2 pe-0.5 text-xs text-foreground-strong"
            >
              <span>{filter.label}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                mobileSize="touch"
                onClick={() => onRemoveFilter(filter.id)}
                aria-label={`Remove filter ${filter.label}`}
                className="size-6 text-muted-foreground hover:bg-sheet hover:text-destructive"
              >
                <CloseIcon className="size-3" aria-hidden="true" />
              </Button>
            </span>
          ))}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={onResetFilters}
            className="ms-auto"
          >
            Reset filters
          </Button>
        </Row>
      ) : null}
    </>
  );
}

function ExploreInspectedPairBar({
  inspectedPair,
  onInspect,
  onClose,
}: {
  inspectedPair: InspectedRelationshipPair;
  onInspect: (
    target: PlotInspectTarget,
    source: PlotQueryOutput,
    requests: readonly PlotSeriesRequest[],
  ) => void;
  onClose: () => void;
}) {
  return (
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
            onInspect(
              {
                series,
                bucket,
                bucketIndex,
                buckets: inspectedPair.source.buckets,
                value: series.values[bucketIndex] ?? null,
              },
              inspectedPair.source,
              inspectedPair.requests,
            )
          }
        >
          {series.label} · {bucket.label}
        </Button>
      ))}
      <Button variant="ghost" size="xs" onClick={onClose}>
        Close pair
      </Button>
    </section>
  );
}

function ExplorePanelsGrid({
  deskLayout,
  panels,
  renderPanel,
}: {
  deskLayout: ExploreDeskLayout;
  panels: readonly ExplorePanelState[];
  renderPanel: (panel: ExplorePanelState, index: number) => ReactNode;
}) {
  if (deskLayout === "focus") {
    return <div className="min-w-0">{renderPanel(panels[0]!, 0)}</div>;
  }
  if (deskLayout === "pair") {
    return (
      <div className="min-w-0">
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {panels.slice(0, 2).map((p, i) => renderPanel(p, i))}
        </div>
      </div>
    );
  }
  return (
    <div className="min-w-0">
      <Stack gap="sm">
        {renderPanel(panels[0]!, 0)}
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {panels.slice(1, 3).map((p, i) => renderPanel(p, i + 1))}
        </div>
      </Stack>
    </div>
  );
}

function ResolvedWorkbench({
  search,
  onSearchChange,
  slots,
  renderCanvas,
  catalog,
}: ExploreWorkbenchProps & { catalog: PlotCatalogOutput }) {
  const evidence = usePlotEvidence();
  const [inspectedPair, setInspectedPair] =
    useState<InspectedRelationshipPair | null>(null);
  useEffect(() => {
    setInspectedPair(null);
  }, [search]);

  const metrics = catalog.metrics;
  const presets: readonly PlotPreset[] = catalog.presets;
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

  const { panelInputs, panelQueries } = useExplorePanelQueries(
    deskState,
    panelResolutions,
    isAllTime,
  );

  const dataByPanelId = new Map(
    deskState.panels.map((panel, idx) => [panel.id, panelQueries[idx]?.data]),
  );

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

  const activePanelInput = panelInputs[activePanelIndex];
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

  const donutReason = resolveDonutUnavailableReason(
    activePanelData,
    activePanel,
    metricById,
  );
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
      commitState({ ...deskState, ...deskOverrides, panels: nextPanels });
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
      const isSingle = deskState.panels.length === 1;
      const usesStarterRange =
        isSingle &&
        !deskState.from &&
        initialPanelDays(deskState, activePanel, activePreset) !== undefined;
      updatePanelAt(
        activePanelIndex,
        (panel) => ({
          ...panel,
          title: titleAfterEditingPanel(panel, metricById),
          presetId: undefined,
          series: assignStableSeriesKeys(nextSeries),
          formulas: undefined,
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
      metricById,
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
    if (deskState.filters.some((f) => f.id === candidate.id)) return;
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

  const inspectHighlight = () => {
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
      { requests: effectiveSeriesByPanelId.get(highlight.sourcePanelId) },
    );
  };

  // Keyboard shortcuts: Escape clears highlight (not filters), Enter inspects, Cmd/Ctrl+Z undoes.
  const handleDeskKeyDown = useEffectEvent((event: KeyboardEvent) => {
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
      !event.shiftKey &&
      undoStack.length > 0
    ) {
      event.preventDefault();
      handleUndo();
    }
  });

  useEffect(() => {
    window.addEventListener("keydown", handleDeskKeyDown);
    return () => window.removeEventListener("keydown", handleDeskKeyDown);
  }, []);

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

  const addMetricToActivePanel = (
    metric: PlotMetricDescriptor,
    nextGranularity?: PlotGranularity,
  ) =>
    updateActiveSeries(
      [
        ...activePanel.series,
        { metric: metric.id, groupBy: defaultGroupByForMetric(metric) },
      ],
      nextGranularity,
    );

  const pivotSlot =
    deskState.view === "pivot"
      ? (slots?.pivotTable?.({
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
        (activePanelData && activePanelInput?.success ? (
          <Suspense fallback={<Skeleton className="h-32" />}>
            <ExactLedger
              key={activePanel.id}
              state={activePanel.ledger}
              onStateChange={(ledger) =>
                commitState(
                  {
                    ...deskState,
                    panels: deskState.panels.map((p) =>
                      p.id === activePanel.id ? { ...p, ledger } : p,
                    ),
                  },
                  { replace: true, skipUndo: true },
                )
              }
              input={activePanelInput.data}
              data={activePanelData}
              inspect={inspectActive}
            />
          </Suspense>
        ) : null))
      : null;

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

        <ExploreDeskToolbar
          deskState={deskState}
          activePanel={activePanel}
          activePanelIndex={activePanelIndex}
          activeGranularity={activeGranularity}
          activeCompare={activeCompare}
          analyticsWindow={analyticsWindow}
          dateTo={dateTo}
          presets={presets}
          metrics={metrics}
          metricById={metricById}
          allStarters={allStarters}
          primarySeriesRequest={primarySeriesRequest}
          primarySeriesDesc={primarySeriesDesc}
          granularityCompat={granularityCompat}
          compareCompat={compareCompat}
          donutReason={donutReason}
          scatterReason={scatterReason}
          preBrush={preBrush}
          starterPickerOpen={starterPickerOpen}
          setStarterPickerOpen={setStarterPickerOpen}
          undoCount={undoStack.length}
          copiedLink={copiedLink}
          slots={slots}
          formulaSlotCtx={formulaSlotCtx}
          eventBandsSlotCtx={eventBandsSlotCtx}
          onResetBrushWindow={resetBrushWindow}
          onApplyStarter={applyStarterToActive}
          onUpdateActiveSeries={updateActiveSeries}
          onAddMetricToActivePanel={addMetricToActivePanel}
          onAddMeasureInSeparatePanel={addMeasureInSeparatePanel}
          onCommitState={commitState}
          onUpdatePanelAt={updatePanelAt}
          onUndo={handleUndo}
          onResetToStarter={resetToStarter}
          onCopyShareLink={copyShareLink}
        />

        <ExploreStatusBanners
          editNotice={editNotice}
          repairs={deskState.repairs}
          repairsDismissed={repairsDismissed}
          filters={deskState.filters}
          onResetToStarter={resetToStarter}
          onDismissRepairs={() => setRepairsDismissed(true)}
          onRemoveFilter={removeFilter}
          onResetFilters={resetFilters}
        />

        <ExploreLinkedReportSection
          deskState={deskState}
          activePanel={activePanel}
          healthAuthorized={catalog.healthAuthorized}
          highlight={highlight}
          dateFrom={dateFrom}
          dateTo={dateTo}
          onClearHighlight={() => setSelection(null)}
          onCommitState={commitState}
        />

        <Suspense fallback={<Skeleton className="h-16" />}>
          {!slots?.formulaBuilder && (
            <FormulaWorkspace
              key={activePanel.id}
              metrics={metrics}
              formulas={activePanel.formulas ?? []}
              starterId={activePanel.starterId}
              data={activePanelData}
              onStarter={(starter) => {
                evidence.close();
                setSelection(null);
                updatePanelAt(
                  activePanelIndex,
                  () => ({
                    ...panelFromStarter(activePanel.id, starter),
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
          <ExploreInspectedPairBar
            inspectedPair={inspectedPair}
            onInspect={(target, source, requests) =>
              evidence.inspect(target, source, { requests })
            }
            onClose={() => setInspectedPair(null)}
          />
        )}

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
            onSelectPanel={setActivePanelId}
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
              <ExplorePanelsGrid
                deskLayout={deskState.deskLayout}
                panels={deskState.panels}
                renderPanel={(panel, index) => (
                  <ExplorePanelCard
                    key={panel.id}
                    panel={panel}
                    index={index}
                    deskState={deskState}
                    activePanelId={activePanel.id}
                    query={panelQueries[index]!}
                    resolution={panelResolutions[index]!}
                    isAllTime={isAllTime}
                    presets={presets}
                    metricById={metricById}
                    highlight={highlight}
                    slots={slots}
                    renderCanvas={renderCanvas}
                    memberStatus={memberStatus}
                    members={members}
                    memberLabels={memberLabels}
                    storedFrom={analyticsWindow.storedFrom}
                    dateTo={dateTo}
                    onSetActivePanelId={setActivePanelId}
                    onSetHighlight={setHighlight}
                    onClearHighlight={() => setSelection(null)}
                    onInspect={(target, data, requests) =>
                      evidence.inspect(target, data, { requests })
                    }
                    onCommitState={commitState}
                    onUpdatePanelAt={updatePanelAt}
                    onBrushWindow={handleBrushWindow}
                    onInspectPair={setInspectedPair}
                    onResetToStarter={resetToStarter}
                  />
                )}
              />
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
                  pivotSlot={pivotSlot}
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
        <span
          title={active ? active.preset.title : undefined}
          className="max-w-[14rem] truncate"
        >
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
                      <span
                        title={item.preset.title}
                        className="block truncate text-xs font-medium text-foreground-strong"
                      >
                        {item.preset.title}
                      </span>
                      <span
                        title={item.preset.subtitle}
                        className="block truncate text-2xs text-muted-foreground"
                      >
                        {item.preset.subtitle}
                      </span>
                      {item.unitSummary || item.groupingSummary ? (
                        <span
                          title={[item.unitSummary, item.groupingSummary]
                            .filter(Boolean)
                            .join(" · ")}
                          className="mt-0.5 block truncate text-2xs text-muted-foreground"
                        >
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
      <LazyTooltip content="This measure has no breakdown dimensions">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-disabled="true"
          onClick={(event) => event.preventDefault()}
          className="cursor-not-allowed opacity-50"
        >
          <span>Break down</span>
        </Button>
      </LazyTooltip>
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
              className="text-2xs text-muted-foreground hover:text-foreground focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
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

  const catalogSections = useMemo<GroupedCatalogSection[]>(
    () =>
      sections.map((section) => ({
        id: section.id,
        title: section.title,
        hint: section.hint,
        groups: section.groups.map(([domain, list]) => {
          const DomainIcon = PLOT_DOMAIN_ICONS[domain];
          return {
            id: domain,
            label: EXPLORE_DOMAIN_LABELS[domain],
            leading: <DomainIcon className="size-3" aria-hidden="true" />,
            items: list.map((m) => {
              const check = checkMeasureAddition(
                activePanel,
                m,
                panelGranularity,
                metricById,
              );
              const selected = check.alreadySelected === true;
              const MetricIcon = PLOT_METRIC_ICONS[m.id];

              if (!selected && !check.ok) {
                return {
                  key: m.id,
                  label: m.shortLabel,
                  customRender: (
                    <div className="rounded-control border border-hairline bg-well/40 p-1.5">
                      <div className="flex items-center justify-between gap-1 text-xs">
                        <span className="flex min-w-0 items-center gap-1 font-medium text-foreground">
                          <MetricIcon
                            className="size-3 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span title={m.shortLabel} className="truncate">
                            {m.shortLabel}
                          </span>
                        </span>
                        <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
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
                        {onOpenSeparatePanel ? (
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
                    </div>
                  ),
                };
              }

              return {
                key: m.id,
                label: m.shortLabel,
                active: selected,
                onSelect: () => onToggle(m),
                leading: (
                  <MetricIcon
                    className="size-3 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                ),
                count: formatMetricMeta(m),
              };
            }),
          };
        }),
      })),
    [
      activePanel,
      metricById,
      onOpenSeparatePanel,
      onSwitchGranularityAndAdd,
      onToggle,
      panelGranularity,
      sections,
    ],
  );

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
              className="h-7 ps-8 text-base md:text-xs"
            />
          </div>
          <span className="font-mono text-2xs text-muted-foreground tabular-nums">
            {activePanel.series.length} of {MAX_SERIES} selected
          </span>
        </div>

        <div className="max-h-[min(60vh,28rem)] overflow-y-auto p-3">
          <GroupedCatalogGrid
            columns={3}
            showCheck
            sections={catalogSections}
            emptyText={`No measures match “${query.trim()}”.`}
          />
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
    return <QueryError query={exact} title="full pivot" />;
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

function titleAfterEditingPanel(
  panel: ExplorePanelState,
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
): string | undefined {
  const firstMetric = panel.series[0]?.metric;
  const starterTitle = panel.starterId
    ? PLOT_FORMULA_STARTER_BY_ID.get(panel.starterId)?.title
    : undefined;
  const measureTitle = firstMetric
    ? metricById.get(firstMetric)?.label
    : undefined;
  // Older links persisted generated titles alongside the original measure or starter.
  return panel.title === (starterTitle ?? measureTitle)
    ? undefined
    : panel.title;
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
  onResetToStarter,
}: {
  resolution: ReturnType<typeof evaluatePanelFilters>;
  metrics: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>;
  onResetToStarter: () => void;
}) {
  if (!resolution.effectiveSeries.length)
    return (
      <div
        role="alert"
        className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-control border border-warning/40 bg-warning-surface px-3 py-2 text-xs text-warning-ink"
      >
        <span>No valid measures. Repair the link or choose a starter.</span>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={onResetToStarter}
        >
          Reset to starter
        </Button>
      </div>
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
