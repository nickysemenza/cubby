import {
  PLOT_PRESETS,
  plotCompareModeSchema,
  plotGranularitySchema,
  plotLayoutModeSchema,
  plotSeriesRequestSchema,
  type PlotAggregation,
  type PlotBucket,
  type PlotCompareMode,
  type PlotDomain,
  type PlotGranularity,
  type PlotGroupBy,
  type PlotLayoutMode,
  type PlotMetricDescriptor,
  type PlotMetricId,
  type PlotPreset,
  type PlotSeriesOut,
  type PlotSeriesRequest,
} from "@cubby/schemas/plot";
import { z } from "zod";

import {
  EXPLORE_URL_VERSION,
  type ExploreDeskLayout,
  type ExploreInspectorView,
  type ExploreSearch,
} from "./explore-search";
import { ALL_TIME_SEARCH_VALUE, plotUnitLabel } from "./plot-format";
import {
  plotTrendlineModeSchema,
  type PlotTrendlineMode,
} from "./plot-trendline";

export const MAX_SERIES = 6;
export const MAX_DIMENSIONS = 3;

export type ExploreFilterKey = PlotMetricDescriptor["supportedFilters"][number];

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
  last: "Latest",
};

export const EXPLORE_GRANULARITY_LABELS: Record<PlotGranularity, string> = {
  day: "Day",
  week: "Week",
  month: "Month",
};

export type ExploreDateBasis =
  | "expense"
  | "shipment_activity"
  | "shipment_delivery"
  | "health_day"
  | "coaching_day"
  | "ai_usage"
  | "entity_record";

export const EXPLORE_DATE_BASIS_LABELS: Record<ExploreDateBasis, string> = {
  expense: "Expense date",
  shipment_activity: "Shipment activity date",
  shipment_delivery: "Delivery date cohort",
  health_day: "Health wake/activity day",
  coaching_day: "Coaching log day",
  ai_usage: "AI usage date",
  entity_record: "Record date",
};

export interface ExplorePanelState {
  id: string;
  title?: string;
  presetId?: string;
  series: PlotSeriesRequest[];
  /** Optional per-panel interval override; inherits desk granularity when omitted. */
  granularity?: PlotGranularity;
  /** Optional per-panel comparison override; inherits desk compare when omitted. */
  compare?: PlotCompareMode;
  layout: PlotLayoutMode;
  trendline: PlotTrendlineMode;
}

export interface ExploreDateSpanFilter {
  from: string;
  to: string;
  basis: ExploreDateBasis;
  label: string;
}

export interface ExploreReportFilter {
  id: string;
  /** Value filter key (omitted for pure date-span filters). */
  filterKey?: ExploreFilterKey;
  /** Filter value (shortcode or enum token). */
  value?: string;
  /** Human-readable display label for filter chips. */
  label: string;
  /** Optional date-span filter scoped to an explicit date basis. */
  dateSpan?: ExploreDateSpanFilter;
}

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

export interface ExploreRepairNotice {
  code: string;
  message: string;
}

export interface ExploreDeskState {
  version: number;
  deskLayout: ExploreDeskLayout;
  panels: ExplorePanelState[];
  activePanelId: string;
  from?: string;
  to?: string;
  granularity: PlotGranularity;
  compare: PlotCompareMode;
  filters: ExploreReportFilter[];
  view: ExploreInspectorView;
  overlays: string[];
  repairs: ExploreRepairNotice[];
}

export interface ExploreStarterItem {
  preset: PlotPreset;
  domainLabel: string;
  unitSummary: string;
  groupingSummary: string | null;
  searchText: string;
}

const DEFAULT_SERIES: PlotSeriesRequest[] = [
  { metric: "expense.spending_net", groupBy: "spendingCategory", topN: 7 },
];

const PANEL_IDS = ["p1", "p2", "p3"] as const;

const PLAIN_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidPlainDate(value: string): boolean {
  if (!PLAIN_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  if (!y || !m || !d || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/** Return the ordered unique breakdown dimensions (0..3) for a series request. */
export function getSeriesDimensions(request: PlotSeriesRequest): PlotGroupBy[] {
  if (request.dimensions && request.dimensions.length > 0) {
    return [...new Set(request.dimensions)].slice(0, MAX_DIMENSIONS);
  }
  if (request.groupBy) return [request.groupBy];
  return [];
}

/**
 * Update a series request with 0..3 ordered unique dimensions while honoring
 * `plotSeriesRequestSchema` (`dimensions` is exclusive with `groupBy`).
 */
export function withSeriesDimensions(
  request: PlotSeriesRequest,
  nextDimensions: readonly PlotGroupBy[],
): PlotSeriesRequest {
  const unique = [...new Set(nextDimensions)].slice(0, MAX_DIMENSIONS);
  if (unique.length === 0) {
    return {
      ...request,
      groupBy: undefined,
      dimensions: undefined,
      topN: undefined,
    };
  }
  if (unique.length === 1) {
    return {
      ...request,
      groupBy: unique[0],
      dimensions: undefined,
      topN: request.topN ?? 7,
    };
  }
  return {
    ...request,
    groupBy: undefined,
    dimensions: unique,
    topN: request.topN ?? 7,
  };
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

/** Compute compatible granularities and human-readable disabled reasons for a panel. */
export function compatibleGranularities(
  series: readonly PlotSeriesRequest[],
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
): {
  allowed: PlotGranularity[];
  disabledReasons: Partial<Record<PlotGranularity, string>>;
} {
  const all: PlotGranularity[] = ["day", "week", "month"];
  const disabledReasons: Partial<Record<PlotGranularity, string>> = {};
  const allowed: PlotGranularity[] = [];

  for (const g of all) {
    const blocking: string[] = [];
    for (const s of series) {
      const desc = metricById.get(s.metric);
      if (desc && !desc.supportedGranularities.includes(g)) {
        blocking.push(desc.shortLabel);
      }
    }
    if (blocking.length === 0) {
      allowed.push(g);
    } else {
      const uniqueBlocking = [...new Set(blocking)];
      const label =
        uniqueBlocking.length === 1
          ? uniqueBlocking[0]!
          : uniqueBlocking.slice(0, 2).join(" & ");
      const fallbackDesc = series
        .map((s) => metricById.get(s.metric))
        .find((d) => d && !d.supportedGranularities.includes(g));
      const supportedList = (
        fallbackDesc?.supportedGranularities ?? ["week", "month"]
      )
        .map((x) => EXPLORE_GRANULARITY_LABELS[x])
        .join(" or ");
      disabledReasons[g] = `${label} requires ${supportedList}`;
    }
  }

  return {
    allowed: allowed.length > 0 ? allowed : ["month"],
    disabledReasons,
  };
}

/** Nearest compatible granularity when repairing or switching intervals. */
export function nearestCompatibleGranularity(
  requested: PlotGranularity,
  allowed: readonly PlotGranularity[],
): PlotGranularity {
  if (allowed.includes(requested)) return requested;
  const order: PlotGranularity[] =
    requested === "day"
      ? ["week", "month", "day"]
      : requested === "week"
        ? ["month", "day", "week"]
        : ["week", "day", "month"];
  return order.find((g) => allowed.includes(g)) ?? allowed[0] ?? "month";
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

export interface PanelFilterResolution {
  appliedFilters: ExploreReportFilter[];
  unaffectedFilters: ExploreReportFilter[];
  effectiveSeries: PlotSeriesRequest[];
  effectiveDateFrom: string;
  effectiveDateTo: string;
}

/**
 * Apply explicit report filters to one panel, preserving unaffected panels
 * honestly and never silently applying a date filter across unlike date bases.
 */
export function evaluatePanelFilters(
  panel: ExplorePanelState,
  filters: readonly ExploreReportFilter[],
  sharedDateFrom: string,
  sharedDateTo: string,
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
): PanelFilterResolution {
  if (filters.length === 0) {
    return {
      appliedFilters: [],
      unaffectedFilters: [],
      effectiveSeries: panel.series,
      effectiveDateFrom: sharedDateFrom,
      effectiveDateTo: sharedDateTo,
    };
  }

  const appliedFilters: ExploreReportFilter[] = [];
  const unaffectedFilters: ExploreReportFilter[] = [];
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
    let matched = false;

    if (filter.filterKey && filter.value !== undefined) {
      for (const req of effectiveSeries) {
        const desc = metricById.get(req.metric);
        if (!desc) continue;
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
        if (!resolvedKey) continue;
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
          continue;
        }
        req.filters = candidateFilters;
        matched = true;
      }
    }

    if (filter.dateSpan) {
      // Never silently apply a date filter across unlike date bases.
      if (panelBases.size === 1 && panelBases.has(filter.dateSpan.basis)) {
        effectiveDateFrom =
          filter.dateSpan.from > effectiveDateFrom
            ? filter.dateSpan.from
            : effectiveDateFrom;
        effectiveDateTo =
          filter.dateSpan.to < effectiveDateTo
            ? filter.dateSpan.to
            : effectiveDateTo;
        if (effectiveDateFrom > effectiveDateTo) {
          effectiveDateFrom = filter.dateSpan.from;
          effectiveDateTo = filter.dateSpan.to;
        }
        matched = true;
      }
    }

    if (matched) {
      appliedFilters.push(filter);
    } else {
      unaffectedFilters.push(filter);
    }
  }

  return {
    appliedFilters,
    unaffectedFilters,
    effectiveSeries,
    effectiveDateFrom,
    effectiveDateTo,
  };
}

export interface HighlightFilterPreview {
  filter: ExploreReportFilter | null;
  matchingPanelIds: string[];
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

/** Pick complementary default presets when expanding from Focus to Pair / Main+2. */
function complementaryPreset(
  existingPresets: readonly (string | undefined)[],
  presets: readonly PlotPreset[],
): PlotPreset | undefined {
  const used = new Set(existingPresets.filter(Boolean));
  const preferredOrder = [
    "finance-top-vendors",
    "shipments-order-to-delivery",
    "shipments-carrier-volume",
    "finance-spending-by-category",
    "system-ai-cost",
  ];
  for (const id of preferredOrder) {
    if (used.has(id)) continue;
    const found = presets.find((p) => p.id === id);
    if (found) return found;
  }
  return presets.find((p) => !used.has(p.id)) ?? presets[0];
}

export function panelFromPreset(
  id: string,
  preset: PlotPreset,
): ExplorePanelState {
  return {
    id,
    presetId: preset.id,
    series: preset.series.map((s) => ({ ...s })),
    layout: preset.layout,
    trendline: preset.layout === "lanes" ? "rolling" : "none",
  };
}

export function expectedPanelCount(deskLayout: ExploreDeskLayout): number {
  if (deskLayout === "pair") return 2;
  if (deskLayout === "main-2") return 3;
  return 1;
}

/** Resize panels to match `focus` (1), `pair` (2), or `main-2` (3). */
export function resizeDeskPanels(
  panels: readonly ExplorePanelState[],
  nextLayout: ExploreDeskLayout,
  presets: readonly PlotPreset[],
): ExplorePanelState[] {
  const targetCount = expectedPanelCount(nextLayout);
  if (panels.length === targetCount) return [...panels];
  if (panels.length > targetCount) {
    return panels.slice(0, targetCount);
  }
  const next = [...panels];
  while (next.length < targetCount) {
    const usedIds = new Set(next.map((p) => p.id));
    const nextId =
      PANEL_IDS.find((id) => !usedIds.has(id)) ?? `p${next.length + 1}`;
    const preset = complementaryPreset(
      next.map((p) => p.presetId),
      presets,
    );
    if (preset) {
      next.push(panelFromPreset(nextId, preset));
    } else {
      next.push({
        id: nextId,
        series: DEFAULT_SERIES.map((s) => ({ ...s })),
        layout: "auto",
        trendline: "none",
      });
    }
  }
  return next;
}

/** Compact JSON schema for serialized panel entries in `?panels=`. */
const serializedPanelSchema = z.object({
  id: z.string().min(1).max(16).optional(),
  title: z.string().max(120).optional(),
  presetId: z.string().max(80).optional(),
  series: z.array(z.unknown()).min(1).max(MAX_SERIES),
  granularity: plotGranularitySchema.optional(),
  compare: plotCompareModeSchema.optional(),
  layout: plotLayoutModeSchema.optional(),
  trendline: plotTrendlineModeSchema.optional(),
});

/** Compact JSON schema for serialized report filters in `?filters=`. */
const serializedFilterSchema = z.object({
  id: z.string().min(1).max(120),
  k: z.string().min(1).max(64).optional(),
  v: z.string().min(1).max(120).optional(),
  l: z.string().min(1).max(120),
  d: z
    .object({
      from: z.string(),
      to: z.string(),
      basis: z.enum([
        "expense",
        "shipment_activity",
        "shipment_delivery",
        "health_day",
        "coaching_day",
        "ai_usage",
        "entity_record",
      ]),
      label: z.string().min(1).max(80),
    })
    .optional(),
});

/** Repair a raw series array against the live metric catalog. */
function repairSeriesList(
  rawList: readonly unknown[],
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
  repairs: ExploreRepairNotice[],
): PlotSeriesRequest[] {
  const repaired: PlotSeriesRequest[] = [];
  for (const item of rawList.slice(0, MAX_SERIES)) {
    const parsed = plotSeriesRequestSchema.safeParse(item);
    if (!parsed.success) {
      // Attempt salvage if metric is valid but dimensions/groupBy collided.
      if (
        item &&
        typeof item === "object" &&
        "metric" in item &&
        typeof item.metric === "string"
      ) {
        const candidateMetric = item.metric as PlotMetricId;
        const desc = metricById.get(candidateMetric);
        if (desc) {
          const rawObj = item as Record<string, unknown>;
          const rawDims = Array.isArray(rawObj.dimensions)
            ? rawObj.dimensions.filter((d): d is PlotGroupBy =>
                desc.supportedGroupBys.includes(d as PlotGroupBy),
              )
            : typeof rawObj.groupBy === "string" &&
                desc.supportedGroupBys.includes(rawObj.groupBy as PlotGroupBy)
              ? [rawObj.groupBy as PlotGroupBy]
              : [];
          repaired.push(
            withSeriesDimensions({ metric: candidateMetric }, rawDims),
          );
          repairs.push({
            code: "repaired_series_dimensions",
            message: `Repaired breakdown dimensions for ${desc.shortLabel}.`,
          });
          continue;
        }
      }
      repairs.push({
        code: "dropped_invalid_series",
        message: "Removed an unrecognized or invalid measure from the link.",
      });
      continue;
    }

    const req = parsed.data;
    const desc = metricById.get(req.metric);
    if (metricById.size > 0 && !desc) {
      repairs.push({
        code: "dropped_unavailable_metric",
        message: `Skipped unavailable measure "${req.metric}".`,
      });
      continue;
    }

    if (desc) {
      const hadConflict =
        Boolean(req.groupBy && req.dimensions && req.dimensions.length > 0) ||
        Boolean(
          req.dimensions &&
          new Set(req.dimensions).size !== req.dimensions.length,
        );
      if (hadConflict) {
        repairs.push({
          code: "repaired_series_dimensions",
          message: `Repaired breakdown dimensions for ${desc.shortLabel}.`,
        });
      }
      const rawDims = getSeriesDimensions(req);
      const validDims = rawDims.filter((d) =>
        desc.supportedGroupBys.includes(d),
      );
      if (validDims.length !== rawDims.length) {
        repairs.push({
          code: "repaired_unsupported_dimension",
          message: `Removed an unsupported breakdown dimension on ${desc.shortLabel}.`,
        });
      }
      repaired.push(withSeriesDimensions(req, validDims));
    } else {
      repaired.push(req);
    }
  }
  return repaired;
}

function parseDateRangeParams(
  rawFrom: string | undefined,
  rawTo: string | undefined,
  repairs: ExploreRepairNotice[],
): { from?: string; to?: string } {
  let from = rawFrom;
  let to = rawTo;
  if (from && from !== ALL_TIME_SEARCH_VALUE && !isValidPlainDate(from)) {
    repairs.push({
      code: "invalid_from_date",
      message: `Ignored invalid start date "${from}".`,
    });
    from = undefined;
  }
  if (to && !isValidPlainDate(to)) {
    repairs.push({
      code: "invalid_to_date",
      message: `Ignored invalid end date "${to}".`,
    });
    to = undefined;
  }
  if (from && from !== ALL_TIME_SEARCH_VALUE && to && from > to) {
    repairs.push({
      code: "swapped_date_range",
      message: "Swapped start and end dates so the range is chronological.",
    });
    return { from: to, to: from };
  }
  return { from, to };
}

function parsePanelsParam(
  rawPanels: string | undefined,
  presets: readonly PlotPreset[],
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
  repairs: ExploreRepairNotice[],
): ExplorePanelState[] {
  if (!rawPanels) return [];
  try {
    const rawJson: unknown = JSON.parse(rawPanels);
    const arr = z.array(serializedPanelSchema).min(1).max(3).safeParse(rawJson);
    if (!arr.success) {
      repairs.push({
        code: "invalid_panels_param",
        message:
          "Could not read saved panel layout from link; restored default panel.",
      });
      return [];
    }
    return arr.data.map((rawPanel, idx) => {
      const repairedSeries = repairSeriesList(
        rawPanel.series,
        metricById,
        repairs,
      );
      const fallbackPreset =
        (rawPanel.presetId
          ? presets.find((p) => p.id === rawPanel.presetId)
          : undefined) ?? presets[0];
      const series =
        repairedSeries.length > 0
          ? repairedSeries
          : (fallbackPreset?.series.map((s) => ({ ...s })) ??
            DEFAULT_SERIES.map((s) => ({ ...s })));
      const layout = rawPanel.layout ?? fallbackPreset?.layout ?? "auto";
      return {
        id: rawPanel.id ?? PANEL_IDS[idx] ?? `p${idx + 1}`,
        title: rawPanel.title,
        presetId: rawPanel.presetId,
        series,
        granularity: rawPanel.granularity,
        compare: rawPanel.compare,
        layout,
        trendline:
          rawPanel.trendline ?? (layout === "lanes" ? "rolling" : "none"),
      };
    });
  } catch {
    // SILENT: malformed URL JSON is reported to the user as an actionable repair notice.
    repairs.push({
      code: "malformed_panels_json",
      message: "Ignored malformed panel parameter in link.",
    });
    return [];
  }
}

function parseLegacySeriesParam(
  rawSeriesParam: string | undefined,
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
  repairs: ExploreRepairNotice[],
): PlotSeriesRequest[] {
  if (!rawSeriesParam) return [];
  try {
    const rawSeries: unknown = JSON.parse(rawSeriesParam);
    if (Array.isArray(rawSeries)) {
      return repairSeriesList(rawSeries, metricById, repairs);
    }
    repairs.push({
      code: "invalid_series_param",
      message: "Ignored invalid series parameter in link.",
    });
    return [];
  } catch {
    // SILENT: malformed URL JSON is reported to the user as an actionable repair notice.
    repairs.push({
      code: "malformed_series_json",
      message: "Ignored malformed series parameter in link.",
    });
    return [];
  }
}

function parseFiltersParam(
  rawFilters: string | undefined,
  repairs: ExploreRepairNotice[],
): ExploreReportFilter[] {
  if (!rawFilters) return [];
  try {
    const rawJson: unknown = JSON.parse(rawFilters);
    const parsed = z.array(serializedFilterSchema).max(12).safeParse(rawJson);
    if (!parsed.success) {
      repairs.push({
        code: "invalid_filters_param",
        message: "Ignored unrecognized report filters in link.",
      });
      return [];
    }
    const filters: ExploreReportFilter[] = [];
    for (const item of parsed.data) {
      if (
        item.d &&
        (!isValidPlainDate(item.d.from) || !isValidPlainDate(item.d.to))
      ) {
        repairs.push({
          code: "invalid_filter_date",
          message: "Removed a report date filter with an invalid date.",
        });
        continue;
      }
      if (!item.k && !item.d) continue;
      filters.push({
        id: item.id,
        filterKey: item.k as ExploreFilterKey | undefined,
        value: item.v,
        label: item.l,
        dateSpan: item.d,
      });
    }
    return filters;
  } catch {
    // SILENT: malformed URL JSON is reported to the user as an actionable repair notice.
    repairs.push({
      code: "malformed_filters_json",
      message: "Ignored malformed report filters in link.",
    });
    return [];
  }
}

/**
 * Parse v1 or v2 `ExploreSearch` into typed `ExploreDeskState`, repairing
 * stale presets, unknown metrics, incompatible intervals, or malformed params.
 */
export function parseExploreSearch(
  search: ExploreSearch,
  presets: readonly PlotPreset[] = PLOT_PRESETS,
  metrics: readonly PlotMetricDescriptor[] = [],
): ExploreDeskState {
  const repairs: ExploreRepairNotice[] = [];
  const metricById = new Map<PlotMetricId, PlotMetricDescriptor>(
    metrics.map((m) => [m.id, m]),
  );

  if (search.v !== undefined && search.v > EXPLORE_URL_VERSION) {
    repairs.push({
      code: "future_url_version",
      message: `Link was created with a newer Explore version (v${search.v}); loaded supported settings.`,
    });
  }

  const { from, to } = parseDateRangeParams(search.from, search.to, repairs);

  // Resolve starter preset (v1 compatibility).
  let matchedPreset: PlotPreset | undefined;
  if (search.preset) {
    matchedPreset = presets.find((p) => p.id === search.preset);
    if (!matchedPreset) {
      repairs.push({
        code: "unknown_preset",
        message: `Starter "${search.preset}" was not found; showing default starter.`,
      });
      matchedPreset = presets[0];
    }
  } else if (!search.series && !search.panels) {
    matchedPreset = presets[0];
  }

  const deskLayout: ExploreDeskLayout = search.desk ?? "focus";
  const baseGranularity: PlotGranularity =
    search.granularity ?? matchedPreset?.granularity ?? "month";
  const baseCompare: PlotCompareMode =
    from === ALL_TIME_SEARCH_VALUE
      ? "none"
      : (search.compare ?? matchedPreset?.compare ?? "none");
  const baseLayout: PlotLayoutMode =
    search.layout ?? matchedPreset?.layout ?? "auto";
  const baseTrendline: PlotTrendlineMode =
    search.trendline ?? (baseLayout === "lanes" ? "rolling" : "none");

  let panels = parsePanelsParam(search.panels, presets, metricById, repairs);
  if (panels.length === 0) {
    const parsedSeries = parseLegacySeriesParam(
      search.series,
      metricById,
      repairs,
    );
    const primarySeries =
      parsedSeries.length > 0
        ? parsedSeries
        : matchedPreset
          ? matchedPreset.series.map((s) => ({ ...s }))
          : DEFAULT_SERIES.map((s) => ({ ...s }));
    panels = [
      {
        id: PANEL_IDS[0],
        presetId: !search.series ? matchedPreset?.id : undefined,
        series: primarySeries,
        layout: baseLayout,
        trendline: baseTrendline,
      },
    ];
  }

  panels = resizeDeskPanels(panels, deskLayout, presets);

  if (metricById.size > 0) {
    panels = panels.map((panel) => {
      const effectiveG = panel.granularity ?? baseGranularity;
      const { allowed } = compatibleGranularities(panel.series, metricById);
      if (!allowed.includes(effectiveG)) {
        const repairedG = nearestCompatibleGranularity(effectiveG, allowed);
        repairs.push({
          code: "repaired_granularity",
          message: `Switched interval from ${EXPLORE_GRANULARITY_LABELS[effectiveG]} to ${EXPLORE_GRANULARITY_LABELS[repairedG]} to match selected measures.`,
        });
        return { ...panel, granularity: repairedG };
      }
      return panel;
    });
  }

  const filters = parseFiltersParam(search.filters, repairs);
  const overlays = search.overlays
    ? [
        ...new Set(
          search.overlays
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ]
    : [];

  return {
    version: EXPLORE_URL_VERSION,
    deskLayout,
    panels,
    activePanelId: panels[0]!.id,
    from,
    to,
    granularity:
      panels.length === 1 && panels[0]!.granularity
        ? panels[0]!.granularity
        : baseGranularity,
    compare: baseCompare,
    filters,
    view: search.view ?? "chart",
    overlays,
    repairs,
  };
}

/**
 * Serialize `ExploreDeskState` back to compact URL search parameters.
 *
 * - Keeps simple single-panel focus links clean and v1-compatible (`preset` / `series`).
 * - Emits `v=2`, `desk`, `panels`, `filters`, `view`, `overlays` whenever
 *   multi-panel layouts, report filters, or non-default views/overlays are active.
 * - NEVER writes transient highlights, tooltips, or private event payloads.
 */
export function serializeExploreState(
  state: ExploreDeskState,
  presets: readonly PlotPreset[] = PLOT_PRESETS,
): ExploreSearch {
  const isMultiPanel = state.deskLayout !== "focus" || state.panels.length > 1;
  const primary = state.panels[0]!;
  const matchedPreset = primary.presetId
    ? presets.find((p) => p.id === primary.presetId)
    : undefined;
  const seriesMatchesPreset =
    Boolean(matchedPreset) &&
    JSON.stringify(primary.series) === JSON.stringify(matchedPreset!.series);

  const hasFilters = state.filters.length > 0;
  const hasOverlays = state.overlays.length > 0;
  const hasCustomView = state.view !== "chart";
  const needsV2 = isMultiPanel || hasFilters || hasOverlays || hasCustomView;

  const serializedFilters = hasFilters
    ? JSON.stringify(
        state.filters.map((f) => ({
          id: f.id,
          ...(f.filterKey ? { k: f.filterKey } : {}),
          ...(f.value !== undefined ? { v: f.value } : {}),
          l: f.label,
          ...(f.dateSpan ? { d: f.dateSpan } : {}),
        })),
      )
    : undefined;

  const serializedPanels = isMultiPanel
    ? JSON.stringify(
        state.panels.map((p) => ({
          id: p.id,
          ...(p.title ? { title: p.title } : {}),
          ...(p.presetId ? { presetId: p.presetId } : {}),
          series: p.series,
          ...(p.granularity ? { granularity: p.granularity } : {}),
          ...(p.compare ? { compare: p.compare } : {}),
          ...(p.layout !== "auto" ? { layout: p.layout } : {}),
          ...(p.trendline !== "none" ? { trendline: p.trendline } : {}),
        })),
      )
    : undefined;

  const primaryGranularity = primary.granularity ?? state.granularity;
  const primaryCompare =
    state.from === ALL_TIME_SEARCH_VALUE
      ? "none"
      : (primary.compare ?? state.compare);

  return {
    v: needsV2 ? EXPLORE_URL_VERSION : undefined,
    preset: !isMultiPanel && seriesMatchesPreset ? primary.presetId : undefined,
    from: state.from,
    to: state.to,
    granularity: primaryGranularity,
    compare: primaryCompare !== "none" ? primaryCompare : undefined,
    layout:
      !isMultiPanel && primary.layout !== "auto" ? primary.layout : undefined,
    trendline:
      !isMultiPanel && primary.trendline !== "none"
        ? primary.trendline
        : undefined,
    series:
      !isMultiPanel && !seriesMatchesPreset
        ? JSON.stringify(primary.series)
        : undefined,
    desk: state.deskLayout !== "focus" ? state.deskLayout : undefined,
    panels: serializedPanels,
    filters: serializedFilters,
    view: hasCustomView ? state.view : undefined,
    overlays: hasOverlays ? state.overlays.join(",") : undefined,
  };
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
  if (panel.presetId) {
    const preset = presets.find((p) => p.id === panel.presetId);
    if (
      preset &&
      JSON.stringify(panel.series) === JSON.stringify(preset.series)
    ) {
      return preset.title;
    }
  }
  return panel.series
    .map((s) => metricById.get(s.metric)?.shortLabel ?? s.metric)
    .join(" · ");
}
