import {
  PLOT_FORMULA_STARTER_BY_ID,
  PLOT_METRIC_BY_ID,
  plotSeriesRequestSchema,
  type PlotAggregation,
  type PlotBucket,
  type PlotCompareMode,
  type PlotDomain,
  type PlotGranularity,
  type PlotGroupBy,
  type PlotMetricDescriptor,
  type PlotMetricId,
  type PlotPreset,
  type PlotSeriesOut,
  type PlotSeriesRequest,
} from "@cubby/schemas/plot";

import {
  EXPLORE_GRANULARITY_LABELS,
  MAX_DIMENSIONS,
  MAX_SERIES,
  assignStableSeriesKeys,
  compatibleGranularities,
  getSeriesDimensions,
  nearestCompatibleGranularity,
  panelFromPreset,
  parseExploreSearch,
  resizeDeskPanels,
  seriesListsEqual,
  serializeExploreState,
  withSeriesDimensions,
  type ExploreDateBasis,
  type ExploreDeskState,
  type ExploreFilterKey,
  type ExplorePanelState,
  type ExploreReportFilter,
} from "./explore-link";
import { plotUnitLabel } from "./plot-format";
import { reportTitles, type PlotReportState } from "./plot-report-state";

export {
  EXPLORE_GRANULARITY_LABELS,
  MAX_DIMENSIONS,
  MAX_SERIES,
  assignStableSeriesKeys,
  compatibleGranularities,
  getSeriesDimensions,
  panelFromPreset,
  parseExploreSearch,
  resizeDeskPanels,
  serializeExploreState,
  withSeriesDimensions,
  type ExploreDateBasis,
  type ExploreDeskState,
  type ExplorePanelState,
  type ExploreReportFilter,
};

export const EXPLORE_DOMAIN_LABELS: Record<PlotDomain, string> = {
  finance: "Finance",
  health: "Health",
  coaching: "Coaching",
  shipments: "Shipments",
  kitchen: "Kitchen",
  household: "Household",
  garden: "Garden",
  system: "System",
};

export const EXPLORE_GROUP_BY_LABELS: Record<PlotGroupBy, string> = {
  catalogSpec: "Catalog spec",
  spendingCategory: "Category",
  vendor: "Vendor",
  project: "Project",
  costType: "Cost type",
  trade: "Trade",
  beneficiary: "For",
  funder: "Paid by",
  carrier: "Carrier",
  shipmentStatus: "Status",
  sleepStage: "Sleep stage",
  aiFeature: "Feature",
  aiModel: "Model",
  aiProvider: "Provider",
  aiTransport: "Transport",
  purpose: "Purpose",
  trigger: "Trigger",
  status: "Status",
  routine: "Routine",
  ledgerPartyId: "Member",
  vendorId: "Vendor",
  classification: "Classification",
  importOutcome: "Import outcome",
  plantId: "Plant",
  locationId: "Location",
  outcome: "Outcome",
  accountId: "Account",
  kind: "Kind",
  proofTier: "Proof",
};

export const EXPLORE_AGGREGATION_LABELS: Record<PlotAggregation, string> = {
  sum: "Sum",
  avg: "Avg",
  count: "Count",
  min: "Min",
  max: "Max",
  p50: "Median",
  p90: "p90",
};

export const EXPLORE_DATE_BASIS_LABELS: Record<ExploreDateBasis, string> = {
  expense: "Expense date",
  shipment_activity: "Shipment activity date",
  shipment_delivery: "Delivery date cohort",
  health_day: "Health wake/activity day",
  coaching_day: "Coaching log day",
  utility_day: "Day of use",
  ai_usage: "AI usage date",
  entity_record: "Record date",
};

/** Proven effective request identity and filter scope for a highlighted series. */
interface ExploreHighlightRequestScope {
  requestId: string;
  metric: PlotMetricId;
  /** Effective filters on the originating request (`{}` when explicitly unfiltered). */
  filters: NonNullable<PlotSeriesRequest["filters"]>;
}

/** Transient selection highlighted across compatible panels before explicit Filter report. */
export interface ExploreHighlight {
  sourcePanelId: string;
  /** Effective request ID (`seriesKey` or positional `s0`, `s1`, ...) of the highlighted series. */
  sourceRequestId?: string;
  /**
   * Proven effective request scope (requestId + metric + resolved filters from
   * `evaluatePanelFilters`). Omitted when unknown so cross-panel ungrouped
   * matching fails closed.
   */
  sourceScope?: ExploreHighlightRequestScope;
  dimension?: PlotGroupBy;
  key?: string;
  label: string;
  bucket?: PlotBucket | null;
  bucketIndex?: number | null;
  series: PlotSeriesOut;
  value: number | null;
  dateBasis: ExploreDateBasis;
}

/** Find the originating `PlotSeriesRequest` matching an output series's `requestId`. */
export function findSeriesRequestForOutput(
  requests: readonly PlotSeriesRequest[] | undefined,
  series: Pick<PlotSeriesOut, "requestId">,
): PlotSeriesRequest | undefined {
  if (!requests || requests.length === 0) return undefined;
  return requests.find(
    (req, index) => (req.seriesKey ?? `s${index}`) === series.requestId,
  );
}

function normalizeRequestFilterEntries(
  filters: PlotSeriesRequest["filters"] | undefined,
): Array<[string, string]> {
  if (!filters) return [];
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === null || value === "") continue;
    const canonicalKey =
      key === "vendorId" ? "vendor" : key === "member" ? "ledgerPartyId" : key;
    const normalizedValue =
      key === "catalogSpec" && filters.catalogSpec
        ? JSON.stringify([
            filters.catalogSpec.categoryId,
            filters.catalogSpec.tableTitle,
            filters.catalogSpec.columnKey,
            filters.catalogSpec.value,
          ])
        : Array.isArray(value)
          ? JSON.stringify(value.map(String).sort())
          : String(value);
    entries.push([canonicalKey, normalizedValue]);
  }
  entries.sort(([k1, v1], [k2, v2]) =>
    k1 === k2 ? v1.localeCompare(v2) : k1.localeCompare(k2),
  );
  return entries;
}

/**
 * Compare two effective `PlotSeriesRequest["filters"]` objects for canonical
 * scope equivalence (ignoring undefined/empty entries and normalizing aliases).
 */
export function areRequestFiltersEquivalent(
  a: PlotSeriesRequest["filters"] | undefined,
  b: PlotSeriesRequest["filters"] | undefined,
): boolean {
  const normA = normalizeRequestFilterEntries(a);
  const normB = normalizeRequestFilterEntries(b);
  if (normA.length !== normB.length) return false;
  for (let i = 0; i < normA.length; i++) {
    if (normA[i]![0] !== normB[i]![0] || normA[i]![1] !== normB[i]![1]) {
      return false;
    }
  }
  return true;
}

export interface ExploreStarterItem {
  preset: PlotPreset;
  domainLabel: string;
  unitSummary: string;
  groupingSummary: string | null;
  searchText: string;
}

/** Format concise "Agg · Unit" metadata shown beside every metric in Market desk. */
export function formatMetricMeta(desc: PlotMetricDescriptor): string {
  const agg = EXPLORE_AGGREGATION_LABELS[desc.defaultAggregation];
  const unit = plotUnitLabel(desc.unit);
  if (desc.unit === "count" && desc.defaultAggregation === "count") {
    return "Count";
  }
  return `${agg} · ${unit}`;
}

/** Explicit date basis for a metric so cross-basis date filters never silently apply. */
export function metricDateBasis(
  metric: PlotMetricDescriptor | PlotMetricId,
): ExploreDateBasis {
  if (typeof metric !== "string" && metric.timeBasis)
    return metric.timeBasis.basis;
  const id = typeof metric === "string" ? metric : metric.id;
  return PLOT_METRIC_BY_ID.get(id)?.timeBasis?.basis ?? "entity_record";
}

/** Default breakdown for metrics whose only meaningful reading is per part. */
export function defaultGroupByForMetric(
  metric: PlotMetricDescriptor,
): PlotGroupBy | undefined {
  return metric.supportedGroupBys.includes("sleepStage")
    ? "sleepStage"
    : undefined;
}

/** Map a breakdown dimension to its compatible filter key on a target metric. */
function groupByToFilterKey(
  groupBy: PlotGroupBy,
  metric: PlotMetricDescriptor,
): ExploreFilterKey | null {
  if (groupBy === "catalogSpec") return null;
  const supported = new Set<ExploreFilterKey>(metric.supportedFilters);
  if (supported.has(groupBy as ExploreFilterKey)) {
    return groupBy as ExploreFilterKey;
  }
  if (groupBy === "shipmentStatus" && supported.has("status")) {
    return "status";
  }
  if (groupBy === "vendor" && supported.has("vendorId")) {
    return "vendorId";
  }
  if (groupBy === "vendorId" && supported.has("vendor")) {
    return "vendor";
  }
  if (groupBy === "ledgerPartyId" && supported.has("member")) {
    return "member";
  }
  return null;
}

/** Compute disabled reasons for comparison modes. */
export function compatibleCompareModes(
  series: readonly PlotSeriesRequest[],
  isAllTime: boolean,
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
): {
  disabledReasons: Partial<Record<PlotCompareMode, string>>;
} {
  if (isAllTime) {
    return {
      disabledReasons: {
        previous_period: "All time has no prior period",
        prior_year: "All time has no prior year",
      },
    };
  }
  const descriptors = series
    .map((s) => metricById.get(s.metric))
    .filter((d): d is PlotMetricDescriptor => Boolean(d));
  if (descriptors.length > 0 && descriptors.every((d) => !d.supportsCompare)) {
    const reason = "Selected measures do not support period comparison";
    return {
      disabledReasons: {
        previous_period: reason,
        prior_year: reason,
      },
    };
  }
  return { disabledReasons: {} };
}

export interface MeasureAdditionCheck {
  ok: boolean;
  alreadySelected?: boolean;
  reason?: string;
  suggestedGranularity?: PlotGranularity;
  canOpenSeparatePanel: boolean;
}

/**
 * Resolve whether a metric can be added to the active panel at its current
 * granularity, and if not, suggest a compatible interval switch or separate panel.
 */
export function checkMeasureAddition(
  panel: ExplorePanelState,
  metric: PlotMetricDescriptor,
  panelGranularity: PlotGranularity,
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
): MeasureAdditionCheck {
  if (panel.series.some((s) => s.metric === metric.id)) {
    return { ok: true, alreadySelected: true, canOpenSeparatePanel: false };
  }
  if (panel.series.length >= MAX_SERIES) {
    return {
      ok: false,
      reason: `Panels hold up to ${MAX_SERIES} measures`,
      canOpenSeparatePanel: true,
    };
  }
  if (!metric.supportedGranularities.includes(panelGranularity)) {
    const nextSeries: PlotSeriesRequest[] = [
      ...panel.series,
      { metric: metric.id },
    ];
    const { allowed } = compatibleGranularities(nextSeries, metricById);
    const suggestedGranularity = nearestCompatibleGranularity(
      panelGranularity,
      allowed,
    );
    const supportedText = metric.supportedGranularities
      .map((g) => EXPLORE_GRANULARITY_LABELS[g])
      .join(" or ");
    return {
      ok: false,
      reason: `${metric.shortLabel} requires ${supportedText} buckets (currently ${EXPLORE_GRANULARITY_LABELS[panelGranularity]})`,
      suggestedGranularity: metric.supportedGranularities.includes(
        suggestedGranularity,
      )
        ? suggestedGranularity
        : metric.supportedGranularities[0],
      canOpenSeparatePanel: true,
    };
  }
  return { ok: true, canOpenSeparatePanel: false };
}

interface PanelFilterConflict {
  filter: ExploreReportFilter;
  reason: string;
  /** Series keys affected by a value-filter conflict (omitted for panel-wide date conflicts). */
  seriesKeys?: string[];
}

interface PanelSeriesFilterStatus {
  seriesKey: string;
  metric: PlotMetricId;
  appliedFilterIds: string[];
  unaffectedFilterIds: string[];
  conflictingFilterIds: string[];
}

export interface PanelFilterResolution {
  appliedFilters: ExploreReportFilter[];
  /** Filters that applied to at least one series in a multi-series panel, but not every series. */
  partiallyAppliedFilters: ExploreReportFilter[];
  unaffectedFilters: ExploreReportFilter[];
  conflicts: PanelFilterConflict[];
  /** Per-series compatibility and conflict status so UI can label unaffected series explicitly. */
  seriesStatus: PanelSeriesFilterStatus[];
  effectiveSeries: PlotSeriesRequest[];
  effectiveDateFrom: string;
  effectiveDateTo: string;
}

/**
 * Apply explicit report filters to one panel by intersecting restrictions,
 * reporting conflicts explicitly instead of overwriting existing scope or
 * disjoint date ranges, and tracking compatibility for every series request.
 */
export function evaluatePanelFilters(
  panel: ExplorePanelState,
  filters: readonly ExploreReportFilter[],
  sharedDateFrom: string,
  sharedDateTo: string,
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
): PanelFilterResolution {
  const seriesStatus: PanelSeriesFilterStatus[] = panel.series.map(
    (s, idx) => ({
      seriesKey: s.seriesKey ?? `s${idx}`,
      metric: s.metric,
      appliedFilterIds: [],
      unaffectedFilterIds: [],
      conflictingFilterIds: [],
    }),
  );

  if (filters.length === 0) {
    return {
      appliedFilters: [],
      partiallyAppliedFilters: [],
      unaffectedFilters: [],
      conflicts: [],
      seriesStatus,
      effectiveSeries: panel.series,
      effectiveDateFrom: sharedDateFrom,
      effectiveDateTo: sharedDateTo,
    };
  }

  const appliedFilters: ExploreReportFilter[] = [];
  const partiallyAppliedFilters: ExploreReportFilter[] = [];
  const unaffectedFilters: ExploreReportFilter[] = [];
  const conflicts: PanelFilterConflict[] = [];
  let effectiveDateFrom = sharedDateFrom;
  let effectiveDateTo = sharedDateTo;

  const panelBases = new Set(
    panel.series.map((s) =>
      metricDateBasis(metricById.get(s.metric) ?? s.metric),
    ),
  );

  // Clone series filters so we never mutate state in place.
  const effectiveSeries = panel.series.map((s) => ({
    ...s,
    filters: s.filters ? { ...s.filters } : undefined,
  }));

  for (const filter of filters) {
    let appliedToAny = false;
    let appliedSeriesCount = 0;
    let hadDateConflict = false;
    const conflictingSeriesKeys: string[] = [];
    const conflictReasons: string[] = [];

    if (filter.filterKey && filter.value !== undefined) {
      for (let idx = 0; idx < effectiveSeries.length; idx++) {
        const req = effectiveSeries[idx]!;
        const status = seriesStatus[idx]!;
        const desc = metricById.get(req.metric);
        if (!desc) {
          status.unaffectedFilterIds.push(filter.id);
          continue;
        }
        // Support direct key or mapped alias (e.g. vendor <-> vendorId, ledgerPartyId <-> member).
        const resolvedKey = desc.supportedFilters.includes(filter.filterKey)
          ? filter.filterKey
          : filter.filterKey === "vendor" &&
              desc.supportedFilters.includes("vendorId")
            ? "vendorId"
            : filter.filterKey === "vendorId" &&
                desc.supportedFilters.includes("vendor")
              ? "vendor"
              : filter.filterKey === "ledgerPartyId" &&
                  desc.supportedFilters.includes("member")
                ? "member"
                : null;
        if (!resolvedKey) {
          status.unaffectedFilterIds.push(filter.id);
          continue;
        }

        const existingValue = req.filters
          ? (req.filters as Record<string, unknown>)[resolvedKey]
          : undefined;
        if (existingValue !== undefined) {
          if (String(existingValue) === String(filter.value)) {
            appliedToAny = true;
            appliedSeriesCount += 1;
            status.appliedFilterIds.push(filter.id);
          } else {
            conflictingSeriesKeys.push(status.seriesKey);
            status.conflictingFilterIds.push(filter.id);
            conflictReasons.push(
              `Cannot apply "${filter.label}" to ${desc.shortLabel} because it conflicts with existing ${resolvedKey} scope.`,
            );
          }
          continue;
        }

        const candidateFilters = {
          ...req.filters,
          [resolvedKey]: filter.value,
        };
        if (
          !plotSeriesRequestSchema.safeParse({
            ...req,
            filters: candidateFilters,
          }).success
        ) {
          conflictingSeriesKeys.push(status.seriesKey);
          status.conflictingFilterIds.push(filter.id);
          conflictReasons.push(
            `Filter "${filter.label}" has an invalid ${resolvedKey} value for ${desc.shortLabel}.`,
          );
          continue;
        }
        req.filters = candidateFilters;
        appliedToAny = true;
        appliedSeriesCount += 1;
        status.appliedFilterIds.push(filter.id);
      }
    }

    if (filter.dateSpan) {
      // Never silently apply a date filter across unlike date bases.
      if (
        effectiveSeries.length > 0 &&
        panelBases.size === 1 &&
        panelBases.has(filter.dateSpan.basis)
      ) {
        const nextFrom =
          filter.dateSpan.from > effectiveDateFrom
            ? filter.dateSpan.from
            : effectiveDateFrom;
        const nextTo =
          filter.dateSpan.to < effectiveDateTo
            ? filter.dateSpan.to
            : effectiveDateTo;
        if (nextFrom > nextTo) {
          hadDateConflict = true;
          conflicts.push({
            filter,
            reason: `Date filter "${filter.label}" does not overlap the active date range (${effectiveDateFrom} to ${effectiveDateTo}).`,
          });
          for (const status of seriesStatus) {
            if (!status.conflictingFilterIds.includes(filter.id)) {
              status.conflictingFilterIds.push(filter.id);
            }
          }
        } else {
          effectiveDateFrom = nextFrom;
          effectiveDateTo = nextTo;
          appliedToAny = true;
          if (!filter.filterKey || filter.value === undefined) {
            appliedSeriesCount = effectiveSeries.length;
            for (const status of seriesStatus) {
              status.appliedFilterIds.push(filter.id);
            }
          }
        }
      } else if (!filter.filterKey) {
        for (const status of seriesStatus) {
          status.unaffectedFilterIds.push(filter.id);
        }
      }
    }

    if (conflictingSeriesKeys.length > 0) {
      conflicts.push({
        filter,
        reason:
          conflictReasons[0] ??
          `Filter "${filter.label}" conflicts with existing panel scope.`,
        seriesKeys: conflictingSeriesKeys,
      });
    }

    if (appliedToAny) {
      appliedFilters.push(filter);
      if (
        effectiveSeries.length > 1 &&
        appliedSeriesCount < effectiveSeries.length
      ) {
        partiallyAppliedFilters.push(filter);
      }
    } else if (conflictingSeriesKeys.length === 0 && !hadDateConflict) {
      unaffectedFilters.push(filter);
    }
  }

  return {
    appliedFilters,
    partiallyAppliedFilters,
    unaffectedFilters,
    conflicts,
    seriesStatus,
    effectiveSeries,
    effectiveDateFrom,
    effectiveDateTo,
  };
}

interface HighlightFilterReportEvaluation {
  appliedFilters: readonly ExploreReportFilter[];
  unaffectedFilters: readonly {
    filter: ExploreReportFilter;
    reason: string;
  }[];
  conflicts: readonly {
    filter: ExploreReportFilter;
    reason: string;
  }[];
}

type ReportFilterEvaluator = (
  report: PlotReportState,
  filters: readonly ExploreReportFilter[],
  dateFrom: string,
  dateTo: string,
) => HighlightFilterReportEvaluation;

interface HighlightFilterReportPreview {
  reportId: PlotReportState["id"];
  title: string;
  status: "applied" | "conflict" | "unaffected";
  /** Human-readable conflict or incompatibility reason(s) for the mounted report. */
  reasons: string[];
}

export interface HighlightFilterPreviewContext {
  filters?: readonly ExploreReportFilter[];
  dateFrom?: string;
  dateTo?: string;
  /** Currently mounted specialized 3A report, if any. */
  report?: PlotReportState;
  /** Evaluator matching `PlotReport`'s `evaluateReportFilters` (injected to avoid circular imports). */
  evaluateReport?: ReportFilterEvaluator;
}

interface HighlightFilterPanelPreview {
  panelId: string;
  status: "applied" | "partial" | "conflict" | "unaffected";
  /** Series keys in this panel that the candidate filter will narrow. */
  appliedSeriesKeys: string[];
  /** Series keys in this panel that do not support this filter. */
  unaffectedSeriesKeys: string[];
  /** Series keys in this panel that conflict with the candidate filter. */
  conflictingSeriesKeys: string[];
  /** Human-readable conflict reason(s) for this panel, if any. */
  conflictReasons: string[];
}

export interface HighlightFilterPreview {
  filter: ExploreReportFilter | null;
  matchingPanelIds: string[];
  partialPanelIds?: string[];
  conflictingPanelIds?: string[];
  unaffectedPanelIds: string[];
  /** Per-panel preview breakdown against active dates and filters. */
  panelPreviews?: HighlightFilterPanelPreview[];
  /** Preview for a mounted specialized 3A report, when present. */
  reportPreview?: HighlightFilterReportPreview;
  /** True when the candidate filter is already in the active report filters. */
  alreadyApplied?: boolean;
  reason?: string;
}

function evaluateCandidateAcrossPanels(
  candidate: ExploreReportFilter,
  panels: readonly ExplorePanelState[],
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
  context?: HighlightFilterPreviewContext,
): HighlightFilterPreview {
  const existingFilters = context?.filters ?? [];
  const dateFrom = context?.dateFrom ?? "2000-01-01";
  const dateTo = context?.dateTo ?? "2099-12-31";
  const alreadyApplied = existingFilters.some((f) => f.id === candidate.id);
  const evalFilters = alreadyApplied
    ? existingFilters
    : [...existingFilters, candidate];

  const matchingPanelIds: string[] = [];
  const partialPanelIds: string[] = [];
  const conflictingPanelIds: string[] = [];
  const unaffectedPanelIds: string[] = [];
  const panelPreviews: HighlightFilterPanelPreview[] = [];

  for (const panel of panels) {
    const res = evaluatePanelFilters(
      panel,
      evalFilters,
      dateFrom,
      dateTo,
      metricById,
    );
    const candidateApplied = res.appliedFilters.some(
      (f) => f.id === candidate.id,
    );
    const candidatePartial = res.partiallyAppliedFilters.some(
      (f) => f.id === candidate.id,
    );
    const candidateConflicts = res.conflicts.filter(
      (c) => c.filter.id === candidate.id,
    );
    const appliedSeriesKeys = res.seriesStatus
      .filter((s) => s.appliedFilterIds.includes(candidate.id))
      .map((s) => s.seriesKey);
    const unaffectedSeriesKeys = res.seriesStatus
      .filter((s) => s.unaffectedFilterIds.includes(candidate.id))
      .map((s) => s.seriesKey);
    const conflictingSeriesKeys = res.seriesStatus
      .filter((s) => s.conflictingFilterIds.includes(candidate.id))
      .map((s) => s.seriesKey);
    const conflictReasons = candidateConflicts.map((c) => c.reason);

    if (candidateConflicts.length > 0) {
      conflictingPanelIds.push(panel.id);
    }
    if (candidateApplied) {
      matchingPanelIds.push(panel.id);
      if (candidatePartial) {
        partialPanelIds.push(panel.id);
      }
    } else if (candidateConflicts.length === 0) {
      unaffectedPanelIds.push(panel.id);
    }

    const status: HighlightFilterPanelPreview["status"] = candidateApplied
      ? candidatePartial || candidateConflicts.length > 0
        ? "partial"
        : "applied"
      : candidateConflicts.length > 0
        ? "conflict"
        : "unaffected";

    panelPreviews.push({
      panelId: panel.id,
      status,
      appliedSeriesKeys,
      unaffectedSeriesKeys,
      conflictingSeriesKeys,
      conflictReasons,
    });
  }

  let reportPreview: HighlightFilterReportPreview | undefined;
  if (context?.report && context.evaluateReport) {
    const reportRes = context.evaluateReport(
      context.report,
      evalFilters,
      dateFrom,
      dateTo,
    );
    const reportApplied = reportRes.appliedFilters.some(
      (f) => f.id === candidate.id,
    );
    const reportConflicts = reportRes.conflicts.filter(
      (c) => c.filter.id === candidate.id,
    );
    const reportUnaffected = reportRes.unaffectedFilters.filter(
      (u) => u.filter.id === candidate.id,
    );
    const status: HighlightFilterReportPreview["status"] = reportApplied
      ? "applied"
      : reportConflicts.length > 0
        ? "conflict"
        : "unaffected";
    const reasons = [
      ...reportConflicts.map((c) => c.reason),
      ...reportUnaffected.map((u) => u.reason),
    ];
    reportPreview = {
      reportId: context.report.id,
      title: reportTitles[context.report.id],
      status,
      reasons,
    };
  }

  return {
    filter: candidate,
    matchingPanelIds,
    partialPanelIds,
    conflictingPanelIds,
    unaffectedPanelIds,
    panelPreviews,
    ...(reportPreview ? { reportPreview } : {}),
    alreadyApplied,
  };
}

/**
 * Preview what "Filter report" will do for the currently highlighted selection,
 * evaluating the candidate against the active date window and report filters so
 * partial matches and conflicts are surfaced before application.
 */
export function previewHighlightAsFilter(
  highlight: ExploreHighlight | null,
  panels: readonly ExplorePanelState[],
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
  context?: HighlightFilterPreviewContext,
): HighlightFilterPreview {
  if (!highlight) {
    return {
      filter: null,
      matchingPanelIds: [],
      unaffectedPanelIds: panels.map((p) => p.id),
      reason: "Select a bar, slice, point, or row first.",
    };
  }

  const isDirectParentGroup = highlight.key === "__direct_parent__";
  const isNonFilterableGroup =
    highlight.series.role === "other" ||
    highlight.series.role === "unresolved" ||
    highlight.key === "__other__" ||
    highlight.key === "__unknown__" ||
    isDirectParentGroup;

  const sourceMetric = metricById.get(highlight.series.metric);

  // Prefer dimension value filter when a concrete breakdown key is highlighted.
  if (highlight.dimension && highlight.key && !isNonFilterableGroup) {
    const filterKey = sourceMetric
      ? groupByToFilterKey(highlight.dimension, sourceMetric)
      : null;

    if (filterKey) {
      const candidate: ExploreReportFilter = {
        id: `${filterKey}:${highlight.key}`,
        filterKey,
        value: highlight.key,
        label: `${EXPLORE_GROUP_BY_LABELS[highlight.dimension]}: ${highlight.label}`,
      };
      return evaluateCandidateAcrossPanels(
        candidate,
        panels,
        metricById,
        context,
      );
    }
  }

  // Fall back to explicit date-basis bucket filter when a bucket is highlighted.
  if (highlight.bucket) {
    const basis = highlight.dateBasis;
    const candidate: ExploreReportFilter = {
      id: `date:${basis}:${highlight.bucket.start}..${highlight.bucket.end}`,
      label: `${highlight.bucket.label} (${EXPLORE_DATE_BASIS_LABELS[basis]})`,
      dateSpan: {
        from: highlight.bucket.start,
        to: highlight.bucket.end,
        basis,
        label: highlight.bucket.label,
      },
    };
    return evaluateCandidateAcrossPanels(
      candidate,
      panels,
      metricById,
      context,
    );
  }

  return {
    filter: null,
    matchingPanelIds: [],
    unaffectedPanelIds: panels.map((p) => p.id),
    reason: isDirectParentGroup
      ? "Direct-parent groups cannot be applied as a report filter."
      : isNonFilterableGroup
        ? "Other and Unknown groups cannot be applied as a report filter."
        : "This selection cannot filter other panels directly.",
  };
}

/** Build a highlight object from a PlotCanvas click target. */
export function buildHighlightFromTarget(
  sourcePanelId: string,
  panel: ExplorePanelState,
  target: {
    series: PlotSeriesOut;
    bucket: PlotBucket | null;
    bucketIndex: number | null;
    value: number | null;
  },
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
  options?: {
    /** Effective requests from `evaluatePanelFilters(panel, ...).effectiveSeries`. */
    effectiveSeries?: readonly PlotSeriesRequest[];
  },
): ExploreHighlight {
  const pathLast =
    target.series.path && target.series.path.length > 0
      ? target.series.path[target.series.path.length - 1]
      : undefined;

  const effectiveReq = findSeriesRequestForOutput(
    options?.effectiveSeries,
    target.series,
  );
  const panelReq = findSeriesRequestForOutput(panel.series, target.series);
  const uniqueMetricFallback = (() => {
    const byMetric = (options?.effectiveSeries ?? panel.series).filter(
      (s) => s.metric === target.series.metric,
    );
    return byMetric.length === 1 ? byMetric[0] : undefined;
  })();
  const matchingReq = effectiveReq ?? panelReq ?? uniqueMetricFallback;
  const reqDims = matchingReq ? getSeriesDimensions(matchingReq) : [];

  const sourceScope: ExploreHighlightRequestScope | undefined =
    effectiveReq && effectiveReq.metric === target.series.metric
      ? {
          requestId: target.series.requestId,
          metric: target.series.metric,
          filters: effectiveReq.filters ? { ...effectiveReq.filters } : {},
        }
      : undefined;

  const dimension = pathLast?.dimension ?? reqDims[0];
  const key = pathLast?.key ?? target.series.breakdownKey ?? undefined;
  const label =
    pathLast?.label ??
    target.series.breakdownLabel ??
    target.bucket?.label ??
    target.series.label;

  return {
    sourcePanelId,
    sourceRequestId: target.series.requestId,
    ...(sourceScope ? { sourceScope } : {}),
    dimension,
    key,
    label,
    bucket: target.bucket,
    bucketIndex: target.bucketIndex,
    series: target.series,
    value: target.value,
    dateBasis: metricDateBasis(
      metricById.get(target.series.metric) ?? target.series.metric,
    ),
  };
}

/** Swap two panels in place while preserving shared dates and applied filters. */
export function swapDeskPanels(
  panels: readonly ExplorePanelState[],
  indexA: number,
  indexB: number,
): ExplorePanelState[] {
  if (
    indexA === indexB ||
    indexA < 0 ||
    indexB < 0 ||
    indexA >= panels.length ||
    indexB >= panels.length
  ) {
    return [...panels];
  }
  const next = [...panels];
  const a = next[indexA]!;
  const b = next[indexB]!;
  next[indexA] = b;
  next[indexB] = a;
  return next;
}

/** Build searchable starter descriptors enriched with unit and grouping hints. */
export function buildExploreStarters(
  presets: readonly PlotPreset[],
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
): ExploreStarterItem[] {
  return presets.map((preset) => {
    const units = [
      ...new Set(
        preset.series
          .map((s) => metricById.get(s.metric))
          .filter((d): d is PlotMetricDescriptor => Boolean(d))
          .map((d) => formatMetricMeta(d)),
      ),
    ];
    const dims = [
      ...new Set(
        preset.series.flatMap((s) =>
          getSeriesDimensions(s).map((g) => EXPLORE_GROUP_BY_LABELS[g]),
        ),
      ),
    ];
    const domainLabel = EXPLORE_DOMAIN_LABELS[preset.domain];
    const unitSummary = units.join(" · ");
    const groupingSummary = dims.length > 0 ? `by ${dims.join(" › ")}` : null;
    return {
      preset,
      domainLabel,
      unitSummary,
      groupingSummary,
      searchText:
        `${preset.title} ${preset.subtitle} ${domainLabel} ${unitSummary} ${groupingSummary ?? ""}`.toLowerCase(),
    };
  });
}

/** Derive a concise human-readable panel title. */
export function panelDisplayTitle(
  panel: ExplorePanelState,
  presets: readonly PlotPreset[],
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
): string {
  if (panel.title) return panel.title;
  if (panel.starterId) {
    const starter = PLOT_FORMULA_STARTER_BY_ID.get(panel.starterId);
    if (starter) {
      return starter.title;
    }
  }
  if (panel.presetId) {
    const preset = presets.find((p) => p.id === panel.presetId);
    if (preset && seriesListsEqual(panel.series, preset.series)) {
      return preset.title;
    }
  }
  if (panel.formulas && panel.formulas.length > 0) {
    return panel.formulas.map((f) => f.label).join(" · ");
  }
  if (panel.series.length === 0) {
    return "No active measures";
  }
  return panel.series
    .map((s) => metricById.get(s.metric)?.shortLabel ?? s.metric)
    .join(" · ");
}
