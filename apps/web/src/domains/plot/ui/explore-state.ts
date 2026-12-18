import {
  PLOT_FORMULA_STARTER_BY_ID,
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
  EXPLORE_LINK_RECOMMENDED_MAX_LENGTH,
  MAX_DIMENSIONS,
  MAX_SERIES,
  assignStableSeriesKeys,
  buildExploreLink,
  compatibleGranularities,
  defaultTrendlineForLayout,
  expectedPanelCount,
  getSeriesDimensions,
  isStarterFormulasMatch,
  isStarterSeriesMatch,
  measureExploreSearchLength,
  nearestCompatibleGranularity,
  normalizeRelationshipState,
  panelFromPreset,
  panelFromStarter,
  parseExploreQueryString,
  parseExploreSearch,
  resizeDeskPanels,
  seriesListsEqual,
  serializeExploreState,
  withSeriesDimensions,
  type BuiltExploreLink,
  type ExploreDateBasis,
  type ExploreDateSpanFilter,
  type ExploreDeskState,
  type ExploreFilterKey,
  type ExplorePanelState,
  type ExploreRepairNotice,
  type ExploreReportFilter,
  type ParseExploreSearchOptions,
  type SerializeExploreStateOptions,
} from "./explore-link";
import { plotUnitLabel } from "./plot-format";

export {
  EXPLORE_GRANULARITY_LABELS,
  EXPLORE_LINK_RECOMMENDED_MAX_LENGTH,
  MAX_DIMENSIONS,
  MAX_SERIES,
  assignStableSeriesKeys,
  buildExploreLink,
  compatibleGranularities,
  defaultTrendlineForLayout,
  expectedPanelCount,
  getSeriesDimensions,
  isStarterFormulasMatch,
  isStarterSeriesMatch,
  measureExploreSearchLength,
  nearestCompatibleGranularity,
  normalizeRelationshipState,
  panelFromPreset,
  panelFromStarter,
  parseExploreQueryString,
  parseExploreSearch,
  resizeDeskPanels,
  seriesListsEqual,
  serializeExploreState,
  withSeriesDimensions,
  type BuiltExploreLink,
  type ExploreDateBasis,
  type ExploreDateSpanFilter,
  type ExploreDeskState,
  type ExploreFilterKey,
  type ExplorePanelState,
  type ExploreRepairNotice,
  type ExploreReportFilter,
  type ParseExploreSearchOptions,
  type SerializeExploreStateOptions,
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
  spendingCategory: "Category",
  vendor: "Vendor",
  project: "Project",
  costType: "Cost type",
  trade: "Trade",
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
  ai_usage: "AI usage date",
  entity_record: "Record date",
};

/** Transient selection highlighted across compatible panels before explicit Filter report. */
export interface ExploreHighlight {
  sourcePanelId: string;
  dimension?: PlotGroupBy;
  key?: string;
  label: string;
  bucket?: PlotBucket | null;
  bucketIndex?: number | null;
  series: PlotSeriesOut;
  value: number | null;
  dateBasis: ExploreDateBasis;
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
  const id = typeof metric === "string" ? metric : metric.id;
  if (id === "shipment.count") return "shipment_activity";
  if (id.startsWith("shipment.")) return "shipment_delivery";
  if (id.startsWith("expense.")) return "expense";
  if (id.startsWith("health.")) return "health_day";
  if (id.startsWith("coaching.")) return "coaching_day";
  if (id.startsWith("ai.")) return "ai_usage";
  return "entity_record";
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
export function groupByToFilterKey(
  groupBy: PlotGroupBy,
  metric: PlotMetricDescriptor,
): ExploreFilterKey | null {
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

export interface PanelFilterConflict {
  filter: ExploreReportFilter;
  reason: string;
  /** Series keys affected by a value-filter conflict (omitted for panel-wide date conflicts). */
  seriesKeys?: string[];
}

export interface PanelSeriesFilterStatus {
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
          appliedSeriesCount = effectiveSeries.length;
          for (const status of seriesStatus) {
            if (!status.appliedFilterIds.includes(filter.id)) {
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

export interface HighlightFilterPreview {
  filter: ExploreReportFilter | null;
  matchingPanelIds: string[];
  partialPanelIds?: string[];
  conflictingPanelIds?: string[];
  unaffectedPanelIds: string[];
  reason?: string;
}

/**
 * Preview what "Filter report" will do for the currently highlighted selection,
 * including which panels can follow and which will remain unfiltered.
 */
export function previewHighlightAsFilter(
  highlight: ExploreHighlight | null,
  panels: readonly ExplorePanelState[],
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
): HighlightFilterPreview {
  if (!highlight) {
    return {
      filter: null,
      matchingPanelIds: [],
      unaffectedPanelIds: panels.map((p) => p.id),
      reason: "Select a bar, slice, point, or row first.",
    };
  }

  const isNonFilterableGroup =
    highlight.series.role === "other" ||
    highlight.series.role === "unresolved" ||
    highlight.key === "__other__" ||
    highlight.key === "__unknown__";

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
      const matchingPanelIds: string[] = [];
      const partialPanelIds: string[] = [];
      const conflictingPanelIds: string[] = [];
      const unaffectedPanelIds: string[] = [];
      for (const panel of panels) {
        const res = evaluatePanelFilters(
          panel,
          [candidate],
          "2000-01-01",
          "2099-12-31",
          metricById,
        );
        if (res.conflicts.length > 0) {
          conflictingPanelIds.push(panel.id);
        }
        if (res.appliedFilters.length > 0) {
          matchingPanelIds.push(panel.id);
          if (res.partiallyAppliedFilters.length > 0) {
            partialPanelIds.push(panel.id);
          }
        } else {
          unaffectedPanelIds.push(panel.id);
        }
      }
      return {
        filter: candidate,
        matchingPanelIds,
        partialPanelIds,
        conflictingPanelIds,
        unaffectedPanelIds,
      };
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
    const matchingPanelIds: string[] = [];
    const unaffectedPanelIds: string[] = [];
    for (const panel of panels) {
      const res = evaluatePanelFilters(
        panel,
        [candidate],
        "2000-01-01",
        "2099-12-31",
        metricById,
      );
      if (res.appliedFilters.length > 0) {
        matchingPanelIds.push(panel.id);
      } else {
        unaffectedPanelIds.push(panel.id);
      }
    }
    return {
      filter: candidate,
      matchingPanelIds,
      unaffectedPanelIds,
    };
  }

  return {
    filter: null,
    matchingPanelIds: [],
    unaffectedPanelIds: panels.map((p) => p.id),
    reason: isNonFilterableGroup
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
): ExploreHighlight {
  const pathLast =
    target.series.path && target.series.path.length > 0
      ? target.series.path[target.series.path.length - 1]
      : undefined;

  const matchingReq = panel.series.find(
    (s) => s.metric === target.series.metric,
  );
  const reqDims = matchingReq ? getSeriesDimensions(matchingReq) : [];

  const dimension = pathLast?.dimension ?? reqDims[0];
  const key = pathLast?.key ?? target.series.breakdownKey ?? undefined;
  const label =
    pathLast?.label ??
    target.series.breakdownLabel ??
    target.bucket?.label ??
    target.series.label;

  return {
    sourcePanelId,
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
