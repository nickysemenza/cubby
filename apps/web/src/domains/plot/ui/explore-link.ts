import {
  PLOT_FORMULA_MAX_FORMULAS,
  PLOT_FORMULA_STARTER_BY_ID,
  PLOT_FORMULA_URL_MAX_LENGTH,
  PLOT_PRESETS,
  PLOT_METRIC_BY_ID,
  decodeStarterUrlState,
  encodeStarterUrlState,
  plotCompareModeSchema,
  plotDateBasisSchema,
  plotFormulaRequestSchema,
  plotGranularitySchema,
  plotLayoutModeSchema,
  plotSeriesRequestSchema,
  type PlotCompareMode,
  type PlotFormulaRequest,
  type PlotFormulaStarter,
  type PlotGranularity,
  type PlotGroupBy,
  type PlotLayoutMode,
  type PlotMetricDescriptor,
  type PlotMetricId,
  type PlotPreset,
  type PlotSeriesRequest,
  type PlotStarterSeriesSpec,
} from "@cubby/schemas/plot";
import { isValidCalendarDate } from "@cubby/schemas/plot-primitives";
import { z } from "zod";

import {
  EXPLORE_URL_VERSION,
  exploreSearchSchema,
  plotRelationshipStateSchema,
  type ExploreDeskLayout,
  type ExploreInspectorView,
  type ExploreSearch,
} from "./explore-search";
import { ALL_TIME_SEARCH_VALUE } from "./plot-format";
import type { PlotRelationshipState } from "./plot-relationship";
import {
  plotReportStateSchema,
  type PlotReportState,
} from "./plot-report-state";
import {
  plotGapModeSchema,
  plotScaleModeSchema,
  type PlotGapMode,
  type PlotScaleMode,
} from "./plot-scale";
import {
  plotTrendlineModeSchema,
  type PlotTrendlineMode,
} from "./plot-trendline";

export const MAX_SERIES = 6;
export const MAX_DIMENSIONS = 3;
export const EXPLORE_LINK_RECOMMENDED_MAX_LENGTH = PLOT_FORMULA_URL_MAX_LENGTH;

export type ExploreFilterKey = PlotMetricDescriptor["supportedFilters"][number];

export const EXPLORE_GRANULARITY_LABELS: Record<PlotGranularity, string> = {
  day: "Day",
  week: "Week",
  month: "Month",
};

export type ExploreDateBasis = z.infer<typeof plotDateBasisSchema>;

export interface ExplorePanelState {
  id: string;
  title?: string;
  presetId?: string;
  starterId?: string;
  series: PlotSeriesRequest[];
  formulas?: PlotFormulaRequest[];
  /** Optional per-panel interval override; inherits desk granularity when omitted. */
  granularity?: PlotGranularity;
  /** Optional per-panel comparison override; inherits desk compare when omitted. */
  compare?: PlotCompareMode;
  layout: PlotLayoutMode;
  trendline: PlotTrendlineMode;
  scaleMode?: PlotScaleMode;
  gapMode?: PlotGapMode;
  relationship?: PlotRelationshipState;
  seriesDisplay?: ExploreSearch["seriesDisplay"];
  facets?: ExploreSearch["facets"];
  ledger?: ExploreSearch["ledger"];
  breakdown?: ExploreSearch["breakdown"];
}

interface ExploreDateSpanFilter {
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

interface ExploreRepairNotice {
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
  report?: PlotReportState;
  shippingRows?: string;
  repairs: ExploreRepairNotice[];
}

export interface ParseExploreSearchOptions {
  /** Starter recipe catalog for resolving `?starter=` and `panel.starterId`. */
  starters?: ReadonlyMap<string, PlotFormulaStarter>;
  /**
   * When `false`, health/coaching starters and metrics are treated as
   * unauthorized and skipped with an actionable repair notice.
   */
  healthAuthorized?: boolean;
  /** Optional allow-list of authorized overlay source keys. */
  allowedOverlays?: ReadonlySet<string>;
}

export interface SerializeExploreStateOptions {
  /** Starter recipe catalog for omitting starter defaults on serialization. */
  starters?: ReadonlyMap<string, PlotFormulaStarter>;
}

export interface BuiltExploreLink {
  search: ExploreSearch;
  queryString: string;
  length: number;
  exceedsRecommendedLength: boolean;
}

const DEFAULT_SERIES: PlotSeriesRequest[] = [
  { metric: "expense.spending_net", groupBy: "spendingCategory", topN: 7 },
];

const PANEL_IDS = ["p1", "p2", "p3"] as const;

/** Default trendline for a given panel layout (`lanes` defaults to `rolling`, others `none`). */
function defaultTrendlineForLayout(layout: PlotLayoutMode): PlotTrendlineMode {
  return layout === "lanes" ? "rolling" : "none";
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
      catalogSpec: undefined,
      topN: undefined,
    };
  }
  if (unique.length === 1) {
    return {
      ...request,
      groupBy: unique[0],
      dimensions: undefined,
      catalogSpec:
        unique[0] === "catalogSpec" ? request.catalogSpec : undefined,
      topN: request.topN ?? 7,
    };
  }
  return {
    ...request,
    groupBy: undefined,
    dimensions: unique,
    catalogSpec: unique.includes("catalogSpec")
      ? request.catalogSpec
      : undefined,
    topN: request.topN ?? 7,
  };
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
    series: assignStableSeriesKeys(preset.series.map(cloneSeriesRequest)),
    layout: preset.layout,
    trendline: defaultTrendlineForLayout(preset.layout),
  };
}

function expectedPanelCount(deskLayout: ExploreDeskLayout): number {
  if (deskLayout === "pair") return 2;
  if (deskLayout === "main-2") return 3;
  return 1;
}

function deskLayoutForPanelCount(count: number): ExploreDeskLayout {
  if (count >= 3) return "main-2";
  if (count === 2) return "pair";
  return "focus";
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
  const preserveBlockedEmpty =
    panels.length > 0 &&
    panels.every((p) => p.series.length === 0 && !p.presetId && !p.starterId);
  while (next.length < targetCount) {
    const usedIds = new Set(next.map((p) => p.id));
    const nextId =
      PANEL_IDS.find((id) => !usedIds.has(id)) ?? `p${next.length + 1}`;
    if (preserveBlockedEmpty) {
      next.push({
        id: nextId,
        series: [],
        layout: "auto",
        trendline: "none",
      });
      continue;
    }
    const preset = complementaryPreset(
      next.map((p) => p.presetId),
      presets,
    );
    if (preset) {
      next.push(panelFromPreset(nextId, preset));
    } else {
      next.push({
        id: nextId,
        series: assignStableSeriesKeys(DEFAULT_SERIES.map(cloneSeriesRequest)),
        layout: "auto",
        trendline: "none",
      });
    }
  }
  return next;
}

function isHealthRestrictedMetric(metric: PlotMetricId): boolean {
  return PLOT_METRIC_BY_ID.get(metric)?.requiresHealthAccess === true;
}

function normalizeExplicitSeriesKey(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return undefined;
  return trimmed;
}

function allocateNextFallbackKey(used: Set<string>): string {
  let n = 0;
  while (used.has(`s${n}`)) {
    n += 1;
  }
  const key = `s${n}`;
  used.add(key);
  return key;
}

/**
 * Fill explicit stable fallback keys (`s0`, `s1`, ...) for any series without
 * a unique explicit `seriesKey`, avoiding collisions with existing keys so
 * deleting or repairing an earlier measure never retargets formulas.
 */
export function assignStableSeriesKeys(
  series: readonly PlotSeriesRequest[],
): PlotSeriesRequest[] {
  if (series.length === 0) return [];
  const reserved = new Set<string>();
  for (const s of series) {
    const key = normalizeExplicitSeriesKey(s.seriesKey);
    if (key) reserved.add(key);
  }
  const emitted = new Set<string>();
  return series.map((s) => {
    const explicit = normalizeExplicitSeriesKey(s.seriesKey);
    const seriesKey =
      explicit && !emitted.has(explicit)
        ? explicit
        : allocateNextFallbackKey(reserved);
    emitted.add(seriesKey);
    reserved.add(seriesKey);
    return cloneSeriesRequest({ ...s, seriesKey });
  });
}

// Historical links resolve implicit keys by original position, even among named inputs.
function assignRawSeriesKeys(rawList: readonly unknown[]): string[] {
  return rawList.map((item, index) => {
    const explicit =
      item && typeof item === "object" && "seriesKey" in item
        ? normalizeExplicitSeriesKey(item.seriesKey)
        : undefined;
    return explicit ?? "s" + index;
  });
}

function cloneSeriesRequest(s: PlotSeriesRequest): PlotSeriesRequest {
  return {
    ...(s.seriesKey !== undefined ? { seriesKey: s.seriesKey } : {}),
    metric: s.metric,
    ...(s.groupBy !== undefined && s.groupBy !== null
      ? { groupBy: s.groupBy }
      : {}),
    ...(s.dimensions !== undefined ? { dimensions: [...s.dimensions] } : {}),
    ...(s.catalogSpec !== undefined &&
    getSeriesDimensions(s).includes("catalogSpec")
      ? { catalogSpec: { ...s.catalogSpec } }
      : {}),
    ...(s.topN !== undefined ? { topN: s.topN } : {}),
    ...(s.filters && Object.keys(s.filters).length > 0
      ? { filters: { ...s.filters } }
      : {}),
  };
}

function cloneFormulaRequest(f: PlotFormulaRequest): PlotFormulaRequest {
  return {
    ...f,
    expression: {
      nodes: f.expression.nodes.map((node) =>
        node.op === "ref" && node.groupPath
          ? { ...node, groupPath: node.groupPath.map((g) => ({ ...g })) }
          : { ...node },
      ),
      ...(f.expression.root !== undefined ? { root: f.expression.root } : {}),
    },
  };
}

function starterSeriesToRequests(
  specs: readonly PlotStarterSeriesSpec[],
): PlotSeriesRequest[] {
  return specs.map((s) => ({
    ...(s.seriesKey ? { seriesKey: s.seriesKey } : {}),
    metric: s.metric as PlotMetricId,
    ...(s.groupBy ? { groupBy: s.groupBy } : {}),
    ...(s.topN !== undefined ? { topN: s.topN } : {}),
  }));
}

/** Build an `ExplorePanelState` from a typed starter recipe definition. */
export function panelFromStarter(
  id: string,
  starter: PlotFormulaStarter,
): ExplorePanelState {
  return {
    id,
    starterId: starter.id,
    series: assignStableSeriesKeys(starterSeriesToRequests(starter.series)),
    ...(starter.formulas.length > 0
      ? { formulas: starter.formulas.map(cloneFormulaRequest) }
      : {}),
    layout: starter.layout,
    trendline: defaultTrendlineForLayout(starter.layout),
  };
}

function canonicalSeriesForCompare(
  series: readonly PlotSeriesRequest[],
): Array<Record<string, unknown>> {
  return series.map((s) => {
    const out: Record<string, unknown> = { metric: s.metric };
    if (s.seriesKey) out.seriesKey = s.seriesKey;
    if (s.groupBy) out.groupBy = s.groupBy;
    if (s.dimensions && s.dimensions.length > 0) out.dimensions = s.dimensions;
    if (s.catalogSpec) out.catalogSpec = s.catalogSpec;
    if (s.topN !== undefined) out.topN = s.topN;
    if (s.filters && Object.keys(s.filters).length > 0) {
      const sortedFilters: Record<string, unknown> = {};
      for (const k of Object.keys(s.filters).sort()) {
        const val = (s.filters as Record<string, unknown>)[k];
        if (val !== undefined) sortedFilters[k] = val;
      }
      if (Object.keys(sortedFilters).length > 0) {
        out.filters = sortedFilters;
      }
    }
    return out;
  });
}

export function seriesListsEqual(
  a: readonly PlotSeriesRequest[],
  b: readonly PlotSeriesRequest[],
): boolean {
  return (
    JSON.stringify(canonicalSeriesForCompare(assignStableSeriesKeys(a))) ===
    JSON.stringify(canonicalSeriesForCompare(assignStableSeriesKeys(b)))
  );
}

/** True when a panel's series match a starter's default series (including keys, dimensions, and absence of extra filters). */
function isStarterSeriesMatch(
  series: readonly PlotSeriesRequest[],
  starter: PlotFormulaStarter,
): boolean {
  return seriesListsEqual(series, starterSeriesToRequests(starter.series));
}

/** True when a panel's formulas match a starter's default formulas. */
function isStarterFormulasMatch(
  formulas: readonly PlotFormulaRequest[] | undefined,
  starter: PlotFormulaStarter,
): boolean {
  return JSON.stringify(formulas ?? []) === JSON.stringify(starter.formulas);
}

/** Normalize relationship state, stripping undefined/default-only keys and returning undefined if empty. */
function normalizeRelationshipState(
  rel: PlotRelationshipState | undefined,
): PlotRelationshipState | undefined {
  if (!rel) return undefined;
  const out: PlotRelationshipState = {};
  if (rel.xSeriesId) out.xSeriesId = rel.xSeriesId;
  if (rel.ySeriesId) out.ySeriesId = rel.ySeriesId;
  if (rel.lag !== undefined && rel.lag !== 0) out.lag = rel.lag;
  if (rel.transform !== undefined && rel.transform !== "levels") {
    out.transform = rel.transform;
  }
  if (rel.showFit !== undefined) out.showFit = rel.showFit;
  if (rel.excludePartial !== undefined) out.excludePartial = rel.excludePartial;
  if (rel.view !== undefined && rel.view !== "scatter") out.view = rel.view;
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeScaleMode(
  mode: PlotScaleMode | undefined,
): PlotScaleMode | undefined {
  return mode && mode !== "auto" ? mode : undefined;
}

function normalizeGapMode(
  mode: PlotGapMode | undefined,
): PlotGapMode | undefined {
  return mode && mode !== "bridge_all" ? mode : undefined;
}

/** Compact JSON schema for serialized panel entries in `?panels=`. */
const serializedPanelSchema = z.object({
  id: z.string().min(1).max(16).optional(),
  title: z.string().max(120).optional(),
  presetId: z.string().max(80).optional(),
  starterId: z.string().max(64).optional(),
  series: z.array(z.unknown()).max(MAX_SERIES).optional(),
  formulas: z.array(z.unknown()).max(PLOT_FORMULA_MAX_FORMULAS).optional(),
  granularity: plotGranularitySchema.optional(),
  compare: plotCompareModeSchema.optional(),
  layout: plotLayoutModeSchema.optional(),
  trendline: plotTrendlineModeSchema.optional(),
  scaleMode: plotScaleModeSchema.optional(),
  gapMode: plotGapModeSchema.optional(),
  relationship: z.unknown().optional(),
  seriesDisplay: exploreSearchSchema.shape.seriesDisplay,
  facets: exploreSearchSchema.shape.facets,
  ledger: exploreSearchSchema.shape.ledger,
  breakdown: exploreSearchSchema.shape.breakdown,
});

/** Compact JSON schema for serialized report filters in `?filters=`. */
const MAX_REPORT_FILTERS = 12;
const serializedFilterSchema = z.object({
  id: z.string().min(1).max(120),
  k: z.string().min(1).max(64).optional(),
  v: z.string().min(1).max(120).optional(),
  l: z.string().min(1).max(120),
  d: z
    .object({
      from: z.string(),
      to: z.string(),
      basis: plotDateBasisSchema,
      label: z.string().min(1).max(80),
    })
    .optional(),
});

function encodeReportFilter(filter: ExploreReportFilter) {
  return {
    id: filter.id,
    ...(filter.filterKey ? { k: filter.filterKey } : {}),
    ...(filter.value !== undefined ? { v: filter.value } : {}),
    l: filter.label,
    ...(filter.dateSpan ? { d: filter.dateSpan } : {}),
  };
}

export function validateReportFilterAddition(
  filter: ExploreReportFilter,
  existing: readonly ExploreReportFilter[],
): string | null {
  if (existing.length >= MAX_REPORT_FILTERS) {
    return `Remove a report filter before adding another. This report supports up to ${MAX_REPORT_FILTERS} filters.`;
  }
  const encoded = encodeReportFilter(filter);
  if (parseFiltersParam(JSON.stringify([encoded]), []).status !== "ok") {
    return "This selection cannot be saved as a report filter. Choose a shorter label or a different selection.";
  }
  return null;
}

interface RepairSeriesResult {
  series: PlotSeriesRequest[];
  droppedRequestIds: Set<string>;
  unauthorizedRequestIds: Set<string>;
  droppedInvalidFilterCount: number;
}

function validateRawSeriesFilters(
  metric: PlotMetricId,
  rawFilters: unknown,
): { ok: true; filters?: PlotSeriesRequest["filters"] } | { ok: false } {
  if (rawFilters === undefined) {
    return { ok: true, filters: undefined };
  }
  if (
    rawFilters === null ||
    typeof rawFilters !== "object" ||
    Array.isArray(rawFilters)
  ) {
    return { ok: false };
  }
  const rawRecord = rawFilters as Record<string, unknown>;
  const definedKeys = Object.keys(rawRecord).filter(
    (key) => rawRecord[key] !== undefined,
  );
  if (definedKeys.length === 0) {
    return { ok: true, filters: undefined };
  }
  const descriptor = PLOT_METRIC_BY_ID.get(metric);
  if (
    descriptor &&
    definedKeys.some(
      (key) => !descriptor.supportedFilters.includes(key as ExploreFilterKey),
    )
  )
    return { ok: false };
  const check = plotSeriesRequestSchema.safeParse({
    metric,
    filters: rawRecord,
  });
  if (!check.success || !check.data.filters) {
    return { ok: false };
  }
  const parsedFilters = check.data.filters as Record<string, unknown>;
  for (const key of definedKeys) {
    if (parsedFilters[key] === undefined) {
      return { ok: false };
    }
  }
  return { ok: true, filters: check.data.filters };
}

/** Repair a raw series array against the live metric catalog and access scope, preserving `seriesKey` and `filters`. */
function repairSeriesList(
  rawList: readonly unknown[],
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
  repairs: ExploreRepairNotice[],
  options?: Pick<ParseExploreSearchOptions, "healthAuthorized">,
): RepairSeriesResult {
  const repaired: PlotSeriesRequest[] = [];
  const droppedRequestIds = new Set<string>();
  const unauthorizedRequestIds = new Set<string>();
  let droppedInvalidFilterCount = 0;

  const slice = rawList.slice(0, MAX_SERIES);
  // Assign stable fallback keys BEFORE any item is dropped or repaired so
  // surviving series never shift indices and formulas never silently retarget.
  const assignedKeys = assignRawSeriesKeys(slice);
  const duplicates = new Set(
    assignedKeys.filter((key, index) => assignedKeys.indexOf(key) !== index),
  );
  if (duplicates.size)
    repairs.push({
      code: "ambiguous_series_key",
      message:
        "Duplicate measure keys. Choose a starter or repair the link before using these formulas.",
    });

  for (let idx = 0; idx < slice.length; idx++) {
    const item = slice[idx];
    const assignedKey = assignedKeys[idx]!;
    if (duplicates.has(assignedKey)) {
      droppedRequestIds.add(assignedKey);
      droppedInvalidFilterCount++;
      continue;
    }
    const rawObj =
      item && typeof item === "object" && !Array.isArray(item)
        ? (item as Record<string, unknown>)
        : null;

    const parsed = plotSeriesRequestSchema.safeParse(
      rawObj ? { ...rawObj, seriesKey: assignedKey } : item,
    );
    if (!parsed.success) {
      if (rawObj && typeof rawObj.metric === "string") {
        const candidateMetric = rawObj.metric as PlotMetricId;
        if (
          options?.healthAuthorized === false &&
          isHealthRestrictedMetric(candidateMetric)
        ) {
          unauthorizedRequestIds.add(assignedKey);
          droppedRequestIds.add(assignedKey);
          repairs.push({
            code: "unauthorized_metric",
            message: `Skipped "${candidateMetric}" because health data access is not enabled.`,
          });
          continue;
        }
        const desc = metricById.get(candidateMetric);
        if (rawObj.filters !== undefined) {
          const filterCheck = validateRawSeriesFilters(
            candidateMetric,
            rawObj.filters,
          );
          if (!filterCheck.ok) {
            droppedInvalidFilterCount += 1;
            droppedRequestIds.add(assignedKey);
            repairs.push({
              code: "dropped_invalid_series_filter",
              message: `Skipped "${desc?.shortLabel ?? candidateMetric}" because its linked filter is invalid; did not broaden to unrestricted data.`,
            });
            continue;
          }
        }
        if (desc) {
          const rawDims = Array.isArray(rawObj.dimensions)
            ? rawObj.dimensions.filter(
                (d): d is PlotGroupBy =>
                  d !== "catalogSpec" &&
                  desc.supportedGroupBys.includes(d as PlotGroupBy),
              )
            : typeof rawObj.groupBy === "string" &&
                rawObj.groupBy !== "catalogSpec" &&
                desc.supportedGroupBys.includes(rawObj.groupBy as PlotGroupBy)
              ? [rawObj.groupBy as PlotGroupBy]
              : [];
          const baseReq: PlotSeriesRequest = {
            seriesKey: assignedKey,
            metric: candidateMetric,
            ...(typeof rawObj.topN === "number" &&
            Number.isInteger(rawObj.topN) &&
            rawObj.topN >= 1 &&
            rawObj.topN <= 20
              ? { topN: rawObj.topN }
              : {}),
          };
          if (rawObj.filters !== undefined) {
            const filterCheck = validateRawSeriesFilters(
              candidateMetric,
              rawObj.filters,
            );
            if (filterCheck.ok && filterCheck.filters) {
              baseReq.filters = filterCheck.filters;
            }
          }
          repaired.push(
            cloneSeriesRequest(withSeriesDimensions(baseReq, rawDims)),
          );
          repairs.push({
            code: "repaired_series_dimensions",
            message: `Repaired breakdown dimensions for ${desc.shortLabel}.`,
          });
          continue;
        }
      }
      droppedRequestIds.add(assignedKey);
      repairs.push({
        code: "dropped_invalid_series",
        message: "Removed an unrecognized or invalid measure from the link.",
      });
      continue;
    }

    const req: PlotSeriesRequest = {
      ...parsed.data,
      seriesKey: assignedKey,
    };

    if (
      options?.healthAuthorized === false &&
      isHealthRestrictedMetric(req.metric)
    ) {
      unauthorizedRequestIds.add(assignedKey);
      droppedRequestIds.add(assignedKey);
      repairs.push({
        code: "unauthorized_metric",
        message: `Skipped "${req.metric}" because health data access is not enabled.`,
      });
      continue;
    }

    if (rawObj && rawObj.filters !== undefined) {
      const filterCheck = validateRawSeriesFilters(req.metric, rawObj.filters);
      if (!filterCheck.ok) {
        const desc = metricById.get(req.metric);
        droppedInvalidFilterCount += 1;
        droppedRequestIds.add(assignedKey);
        repairs.push({
          code: "dropped_invalid_series_filter",
          message: `Skipped "${desc?.shortLabel ?? req.metric}" because its linked filter is invalid; did not broaden to unrestricted data.`,
        });
        continue;
      }
    }

    const desc = metricById.get(req.metric);
    if (metricById.size > 0 && !desc) {
      droppedRequestIds.add(assignedKey);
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
      const validDims = rawDims.filter(
        (d) =>
          desc.supportedGroupBys.includes(d) &&
          (d !== "catalogSpec" || req.catalogSpec),
      );
      if (validDims.length !== rawDims.length) {
        repairs.push({
          code: "repaired_unsupported_dimension",
          message: `Removed an unsupported breakdown dimension on ${desc.shortLabel}.`,
        });
      }
      if (hadConflict || validDims.length !== rawDims.length) {
        repaired.push(cloneSeriesRequest(withSeriesDimensions(req, validDims)));
      } else {
        repaired.push(cloneSeriesRequest(req));
      }
    } else {
      repaired.push(cloneSeriesRequest(req));
    }
  }

  return {
    series: repaired,
    droppedRequestIds,
    unauthorizedRequestIds,
    droppedInvalidFilterCount,
  };
}

/** Validate and filter formulas against schema and the panel's resolved series keys. */
function repairFormulasList(
  rawFormulas: readonly unknown[] | undefined,
  series: readonly PlotSeriesRequest[],
  droppedRequestIds: ReadonlySet<string>,
  unauthorizedRequestIds: ReadonlySet<string>,
  repairs: ExploreRepairNotice[],
): PlotFormulaRequest[] | undefined {
  if (!rawFormulas) return undefined;
  if (rawFormulas.length === 0) return [];

  const validRequestIds = new Set<string>();
  for (let i = 0; i < series.length; i++) {
    const s = series[i]!;
    if (s.seriesKey) {
      validRequestIds.add(s.seriesKey);
    } else {
      validRequestIds.add(`s${i}`);
    }
  }

  const valid: PlotFormulaRequest[] = [];
  const usedFormulaIds = new Set(validRequestIds);
  for (const item of rawFormulas.slice(0, PLOT_FORMULA_MAX_FORMULAS)) {
    const parsed = plotFormulaRequestSchema.safeParse(item);
    if (!parsed.success) {
      repairs.push({
        code: "dropped_invalid_formula",
        message: "Removed an invalid formula from the link.",
      });
      continue;
    }

    const formula = parsed.data;
    const missingRefs: string[] = [];
    const unauthorizedRefs: string[] = [];
    for (const node of formula.expression.nodes) {
      if (node.op !== "ref") continue;
      if (unauthorizedRequestIds.has(node.requestId)) {
        unauthorizedRefs.push(node.requestId);
      } else if (!validRequestIds.has(node.requestId)) {
        missingRefs.push(node.requestId);
      }
    }

    if (unauthorizedRefs.length > 0) {
      repairs.push({
        code: "dropped_unauthorized_formula",
        message: `Skipped formula "${formula.label}" because it depends on restricted data (${unauthorizedRefs.join(", ")}).`,
      });
      continue;
    }

    if (missingRefs.length > 0) {
      const wasDropped = missingRefs.some((r) => droppedRequestIds.has(r));
      repairs.push({
        code: "dropped_stale_formula_ref",
        message: wasDropped
          ? `Skipped formula "${formula.label}" because a referenced measure (${missingRefs.join(", ")}) is unavailable.`
          : `Skipped formula "${formula.label}" because it references unknown series (${missingRefs.join(", ")}).`,
      });
      continue;
    }

    if (usedFormulaIds.has(formula.id)) {
      repairs.push({
        code: "dropped_duplicate_formula_id",
        message: `Skipped formula "${formula.label}" because its ID belongs to another calculation or measure.`,
      });
      continue;
    }
    usedFormulaIds.add(formula.id);
    valid.push(cloneFormulaRequest(formula));
  }

  return valid;
}

function parseRelationshipValue(
  raw: unknown,
  repairs: ExploreRepairNotice[],
): PlotRelationshipState | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = plotRelationshipStateSchema.safeParse(raw);
  if (!parsed.success) {
    repairs.push({
      code: "invalid_relationship_state",
      message: "Ignored invalid relationship settings in link.",
    });
    return undefined;
  }
  const rel = parsed.data;
  if (rel.xSeriesId && rel.ySeriesId && rel.xSeriesId === rel.ySeriesId) {
    repairs.push({
      code: "invalid_relationship_state",
      message:
        "Reset relationship axes because X and Y referenced the same series.",
    });
    return normalizeRelationshipState({
      ...rel,
      xSeriesId: undefined,
      ySeriesId: undefined,
    });
  }
  return normalizeRelationshipState(rel);
}

function parseRelationshipParam(
  rawRel: string | undefined,
  repairs: ExploreRepairNotice[],
): PlotRelationshipState | undefined {
  if (!rawRel) return undefined;
  try {
    const json: unknown = JSON.parse(rawRel);
    return parseRelationshipValue(json, repairs);
  } catch {
    // SILENT: malformed URL JSON is reported to the user as an actionable repair notice.
    repairs.push({
      code: "malformed_relationship_json",
      message: "Ignored malformed relationship parameter in link.",
    });
    return undefined;
  }
}

function parseReportParam(
  rawReport: string | undefined,
  repairs: ExploreRepairNotice[],
  healthAuthorized?: boolean,
): ExploreDeskState["report"] {
  if (!rawReport) return undefined;
  try {
    const json: unknown = JSON.parse(rawReport);
    const parsed = plotReportStateSchema.safeParse(json);
    if (!parsed.success) {
      repairs.push({
        code: "invalid_report_state",
        message: "Ignored invalid report settings in link.",
      });
      return undefined;
    }
    if (
      healthAuthorized === false &&
      ["festival-activity", "sleep-after-concerts"].includes(parsed.data.id)
    ) {
      repairs.push({
        code: "unauthorized_report",
        message:
          "Enable health access to compare outings with sleep or activity.",
      });
      return undefined;
    }
    return parsed.data;
  } catch {
    // SILENT: malformed URL JSON is reported to the user as an actionable repair notice.
    repairs.push({
      code: "malformed_report_json",
      message: "Ignored malformed report parameter in link.",
    });
    return undefined;
  }
}

function isUnboundedAllTime(
  from: string | undefined,
  filters: readonly ExploreReportFilter[],
): boolean {
  return (
    from === ALL_TIME_SEARCH_VALUE &&
    !filters.some((filter) => Boolean(filter.dateSpan))
  );
}

function parseDateRangeParams(
  rawFrom: string | undefined,
  rawTo: string | undefined,
  repairs: ExploreRepairNotice[],
): { from?: string; to?: string } {
  let from = rawFrom;
  let to = rawTo;
  if (
    from !== undefined &&
    from !== ALL_TIME_SEARCH_VALUE &&
    !isValidCalendarDate(from)
  ) {
    repairs.push({
      code: "invalid_from_date",
      message: `Ignored invalid start date "${from}".`,
    });
    from = undefined;
  }
  if (to !== undefined && !isValidCalendarDate(to)) {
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

function resolveAuthorizedStarter(
  starterId: string | undefined,
  starters: ReadonlyMap<string, PlotFormulaStarter>,
  healthAuthorized: boolean | undefined,
  repairs: ExploreRepairNotice[],
): PlotFormulaStarter | undefined {
  if (!starterId) return undefined;
  const starter = starters.get(starterId);
  if (!starter) {
    repairs.push({
      code: "unknown_starter",
      message: `Starter "${starterId}" was not found; showing default starter.`,
    });
    return undefined;
  }
  if (starter.availability !== "available") {
    repairs.push({
      code: "unavailable_starter",
      message: `Starter "${starter.title}" is unavailable (${starter.unavailableReason ?? starter.availability}).`,
    });
    return undefined;
  }
  if (healthAuthorized === false && starter.requiresHealthAccess) {
    repairs.push({
      code: "unauthorized_starter",
      message: `Skipped starter "${starter.title}" because health data access is not enabled.`,
    });
    return undefined;
  }
  return starter;
}

type ParsedPanelsResult =
  | { status: "absent"; panels: [] }
  | { status: "ok"; panels: ExplorePanelState[] }
  | { status: "rejected"; panels: [] };

function parsePanelsParam(
  rawPanels: string | undefined,
  presets: readonly PlotPreset[],
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
  starters: ReadonlyMap<string, PlotFormulaStarter>,
  options: ParseExploreSearchOptions | undefined,
  repairs: ExploreRepairNotice[],
): ParsedPanelsResult {
  if (rawPanels === undefined) return { status: "absent", panels: [] };
  if (rawPanels.trim() === "") {
    repairs.push({
      code: "malformed_panels_json",
      message: "Ignored malformed panel parameter in link.",
    });
    return { status: "rejected", panels: [] };
  }
  try {
    const rawJson: unknown = JSON.parse(rawPanels);
    const arr = z.array(serializedPanelSchema).min(1).max(3).safeParse(rawJson);
    if (!arr.success) {
      repairs.push({
        code: "invalid_panels_param",
        message: "Could not read saved panel layout from link; report paused.",
      });
      return { status: "rejected", panels: [] };
    }

    const usedIds = new Set<string>();
    const panels = arr.data.map((rawPanel, idx) => {
      const matchedStarter = resolveAuthorizedStarter(
        rawPanel.starterId,
        starters,
        options?.healthAuthorized,
        repairs,
      );
      const matchedPreset =
        !matchedStarter && rawPanel.presetId
          ? presets.find((p) => p.id === rawPanel.presetId)
          : undefined;
      if (!matchedStarter && rawPanel.presetId && !matchedPreset) {
        repairs.push({
          code: "unknown_preset",
          message: `Starter "${rawPanel.presetId}" was not found. Check the panel measurements.`,
        });
      }

      const rawSeriesInput: readonly unknown[] = rawPanel.series
        ? rawPanel.series
        : matchedStarter
          ? starterSeriesToRequests(matchedStarter.series)
          : matchedPreset
            ? matchedPreset.series
            : [];

      const {
        series: repairedSeries,
        droppedRequestIds,
        unauthorizedRequestIds,
      } = repairSeriesList(rawSeriesInput, metricById, repairs, options);

      const series = repairedSeries;
      if (!rawSeriesInput.length) {
        repairs.push({
          code: "invalid_panels_param",
          message:
            "A linked panel has no valid measurements. Choose measures to resume.",
        });
      }

      const rawFormulasInput =
        rawPanel.formulas !== undefined
          ? rawPanel.formulas
          : matchedStarter && matchedStarter.formulas.length > 0
            ? matchedStarter.formulas
            : undefined;
      const formulas = repairFormulasList(
        rawFormulasInput,
        series,
        droppedRequestIds,
        unauthorizedRequestIds,
        repairs,
      );

      const layout =
        rawPanel.layout ??
        matchedStarter?.layout ??
        matchedPreset?.layout ??
        "auto";
      const trendline = rawPanel.trendline ?? defaultTrendlineForLayout(layout);
      const scaleMode = normalizeScaleMode(rawPanel.scaleMode);
      const gapMode = normalizeGapMode(rawPanel.gapMode);
      const relationship = parseRelationshipValue(
        rawPanel.relationship,
        repairs,
      );

      let panelId = rawPanel.id ?? PANEL_IDS[idx] ?? `p${idx + 1}`;
      if (usedIds.has(panelId)) {
        const freshId =
          PANEL_IDS.find((id) => !usedIds.has(id)) ?? `p${usedIds.size + 1}`;
        repairs.push({
          code: "repaired_duplicate_panel_id",
          message: `Assigned unique ID "${freshId}" to duplicate panel "${panelId}".`,
        });
        panelId = freshId;
      }
      usedIds.add(panelId);

      return {
        id: panelId,
        seriesDisplay: rawPanel.seriesDisplay,
        facets: rawPanel.facets,
        ledger: rawPanel.ledger,
        breakdown: rawPanel.breakdown,
        ...(rawPanel.title ? { title: rawPanel.title } : {}),
        ...(matchedPreset && series.length > 0
          ? { presetId: matchedPreset.id }
          : {}),
        ...(matchedStarter && series.length > 0
          ? { starterId: matchedStarter.id }
          : {}),
        series,
        ...(formulas ? { formulas } : {}),
        ...(rawPanel.granularity ? { granularity: rawPanel.granularity } : {}),
        ...(rawPanel.compare ? { compare: rawPanel.compare } : {}),
        layout,
        trendline,
        ...(scaleMode ? { scaleMode } : {}),
        ...(gapMode ? { gapMode } : {}),
        ...(relationship ? { relationship } : {}),
      };
    });
    return { status: "ok", panels };
  } catch {
    // SILENT: malformed URL JSON is reported to the user as an actionable repair notice.
    repairs.push({
      code: "malformed_panels_json",
      message: "Ignored malformed panel parameter in link.",
    });
    return { status: "rejected", panels: [] };
  }
}

interface LegacySeriesParseResult extends RepairSeriesResult {
  status: "absent" | "ok" | "rejected";
}

function emptyLegacySeriesResult(
  status: LegacySeriesParseResult["status"],
): LegacySeriesParseResult {
  return {
    status,
    series: [],
    droppedRequestIds: new Set(),
    unauthorizedRequestIds: new Set(),
    droppedInvalidFilterCount: 0,
  };
}

function parseLegacySeriesParam(
  rawSeriesParam: string | undefined,
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
  options: ParseExploreSearchOptions | undefined,
  repairs: ExploreRepairNotice[],
): LegacySeriesParseResult {
  if (rawSeriesParam === undefined) {
    return emptyLegacySeriesResult("absent");
  }
  if (rawSeriesParam.trim() === "") {
    repairs.push({
      code: "malformed_series_json",
      message: "Ignored malformed series parameter in link.",
    });
    return emptyLegacySeriesResult("rejected");
  }
  try {
    const rawSeries: unknown = JSON.parse(rawSeriesParam);
    if (Array.isArray(rawSeries)) {
      return {
        status: "ok",
        ...repairSeriesList(rawSeries, metricById, repairs, options),
      };
    }
    repairs.push({
      code: "invalid_series_param",
      message: "Ignored invalid series parameter in link.",
    });
    return emptyLegacySeriesResult("rejected");
  } catch {
    // SILENT: malformed URL JSON is reported to the user as an actionable repair notice.
    repairs.push({
      code: "malformed_series_json",
      message: "Ignored malformed series parameter in link.",
    });
    return emptyLegacySeriesResult("rejected");
  }
}

function validFilterValue(key: string, value: string) {
  const result = plotSeriesRequestSchema.safeParse({
    metric: "shipment.count",
    filters: { [key]: value },
  });
  return (
    result.success &&
    !!result.data.filters &&
    Object.hasOwn(result.data.filters, key)
  );
}

interface ParsedFiltersResult {
  status: "absent" | "ok" | "rejected";
  filters: ExploreReportFilter[];
}

function parseFiltersParam(
  rawFilters: string | undefined,
  repairs: ExploreRepairNotice[],
): ParsedFiltersResult {
  if (rawFilters === undefined) return { status: "absent", filters: [] };
  if (rawFilters.trim() === "") {
    repairs.push({
      code: "malformed_filters_json",
      message: "Ignored malformed report filters in link.",
    });
    return { status: "rejected", filters: [] };
  }
  try {
    const rawJson: unknown = JSON.parse(rawFilters);
    const parsed = z
      .array(serializedFilterSchema)
      .max(MAX_REPORT_FILTERS)
      .safeParse(rawJson);
    if (!parsed.success) {
      repairs.push({
        code: "invalid_filters_param",
        message: "Ignored unrecognized report filters in link.",
      });
      return { status: "rejected", filters: [] };
    }
    const filters: ExploreReportFilter[] = [];
    const reservedIds = new Set(parsed.data.map((item) => item.id));
    const usedIds = new Set<string>();
    let nextId = 1;
    let hadInvalid = false;
    for (const item of parsed.data) {
      if (
        item.d &&
        (!isValidCalendarDate(item.d.from) ||
          !isValidCalendarDate(item.d.to) ||
          item.d.from > item.d.to)
      ) {
        hadInvalid = true;
        repairs.push({
          code: "invalid_filter_date",
          message: "Removed a report date filter with an invalid date.",
        });
        continue;
      }
      if (
        (!item.k && !item.d) ||
        (item.k && (!item.v || !validFilterValue(item.k, item.v)))
      ) {
        hadInvalid = true;
        repairs.push({
          code: "invalid_filters_param",
          message:
            "This report filter is invalid. Choose a starter to reset it.",
        });
        continue;
      }
      let id = item.id;
      if (usedIds.has(id)) {
        do {
          id = `filter-${nextId++}`;
        } while (reservedIds.has(id));
        reservedIds.add(id);
        repairs.push({
          code: "duplicate_filter_id",
          message:
            "Repaired duplicate report filter IDs. All valid filters were kept.",
        });
      }
      usedIds.add(id);
      filters.push({
        id,
        filterKey: item.k as ExploreFilterKey | undefined,
        value: item.v,
        label: item.l,
        dateSpan: item.d,
      });
    }
    return { status: hadInvalid ? "rejected" : "ok", filters };
  } catch {
    // SILENT: malformed URL JSON is reported to the user as an actionable repair notice.
    repairs.push({
      code: "malformed_filters_json",
      message: "Ignored malformed report filters in link.",
    });
    return { status: "rejected", filters: [] };
  }
}

function parseOverlaysParam(
  rawOverlays: string | undefined,
  allowedOverlays: ReadonlySet<string> | undefined,
  repairs: ExploreRepairNotice[],
): string[] {
  if (!rawOverlays) return [];
  const parsed = [
    ...new Set(
      rawOverlays
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  if (!allowedOverlays) return parsed;
  const kept: string[] = [];
  for (const source of parsed) {
    if (allowedOverlays.has(source)) {
      kept.push(source);
    } else {
      repairs.push({
        code: "unauthorized_overlay",
        message: `Skipped unavailable or unauthorized overlay "${source}".`,
      });
    }
  }
  return kept;
}

function decodeSinglePanelStarterContext(
  search: ExploreSearch,
  from: string | undefined,
  to: string | undefined,
  starters: ReadonlyMap<string, PlotFormulaStarter>,
  options: ParseExploreSearchOptions | undefined,
  repairs: ExploreRepairNotice[],
): {
  matchedStarter?: PlotFormulaStarter;
  decodedFormulas?: readonly PlotFormulaRequest[];
} {
  if (
    search.panels !== undefined ||
    (!search.starter && !search.formula && !search.fv)
  ) {
    return {};
  }

  const decoded = decodeStarterUrlState(
    {
      starter: search.starter,
      preset: search.preset,
      from,
      to,
      granularity: search.granularity,
      compare: search.compare,
      layout: search.layout,
      formula: search.formula,
      fv: search.fv,
    },
    starters,
  );

  const matchedStarter = search.starter
    ? resolveAuthorizedStarter(
        search.starter.trim(),
        starters,
        options?.healthAuthorized,
        repairs,
      )
    : undefined;

  for (const warning of decoded.warnings) {
    if (warning.startsWith("Unknown starter ")) continue;
    repairs.push({
      code: search.formula ? "invalid_formula_param" : "repaired_starter_param",
      message: decoded.repairHint
        ? `${warning} ${decoded.repairHint}`
        : warning,
    });
  }

  const decodedFormulas = search.formula
    ? decoded.state.formulas
    : matchedStarter && matchedStarter.formulas.length > 0
      ? matchedStarter.formulas
      : undefined;

  return { matchedStarter, decodedFormulas };
}

function resolveSinglePanelPreset(
  search: ExploreSearch,
  matchedStarter: PlotFormulaStarter | undefined,
  presets: readonly PlotPreset[],
  repairs: ExploreRepairNotice[],
): PlotPreset | undefined {
  if (matchedStarter) return undefined;
  if (search.preset) {
    const found = presets.find((p) => p.id === search.preset);
    if (!found) {
      repairs.push({
        code: "unknown_preset",
        message: `Starter "${search.preset}" was not found; showing default starter.`,
      });
      return presets[0];
    }
    return found;
  }
  return search.series === undefined && search.panels === undefined
    ? presets[0]
    : undefined;
}

function buildSinglePanelFromSearch(params: {
  search: ExploreSearch;
  matchedStarter?: PlotFormulaStarter;
  matchedPreset?: PlotPreset;
  decodedFormulas?: readonly PlotFormulaRequest[];
  baseLayout: PlotLayoutMode;
  baseTrendline: PlotTrendlineMode;
  presets: readonly PlotPreset[];
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>;
  options?: ParseExploreSearchOptions;
  repairs: ExploreRepairNotice[];
}): { panel: ExplorePanelState; seriesRejected: boolean } {
  const {
    search,
    matchedStarter,
    matchedPreset,
    decodedFormulas,
    baseLayout,
    baseTrendline,
    presets,
    metricById,
    options,
    repairs,
  } = params;

  const parsedSeriesRes = parseLegacySeriesParam(
    search.series,
    metricById,
    options,
    repairs,
  );
  const seriesRejected = parsedSeriesRes.status === "rejected";
  let primarySeries: PlotSeriesRequest[];
  let droppedRequestIds = parsedSeriesRes.droppedRequestIds;
  let unauthorizedRequestIds = parsedSeriesRes.unauthorizedRequestIds;

  if (parsedSeriesRes.status === "rejected") {
    primarySeries = [];
  } else if (parsedSeriesRes.status === "ok") {
    // Explicit `series` param present: honor surviving series or fail closed to []
    // rather than restoring an unrestricted preset, starter, or default.
    primarySeries = parsedSeriesRes.series;
  } else if (matchedStarter) {
    const starterSeriesRes = repairSeriesList(
      starterSeriesToRequests(matchedStarter.series),
      metricById,
      repairs,
      options,
    );
    droppedRequestIds = new Set([
      ...droppedRequestIds,
      ...starterSeriesRes.droppedRequestIds,
    ]);
    unauthorizedRequestIds = new Set([
      ...unauthorizedRequestIds,
      ...starterSeriesRes.unauthorizedRequestIds,
    ]);
    primarySeries =
      starterSeriesRes.series.length > 0
        ? starterSeriesRes.series
        : starterSeriesRes.droppedInvalidFilterCount > 0
          ? []
          : assignStableSeriesKeys(
              presets[0]?.series.map(cloneSeriesRequest) ??
                DEFAULT_SERIES.map(cloneSeriesRequest),
            );
  } else if (matchedPreset) {
    const presetSeriesRes = repairSeriesList(
      matchedPreset.series,
      metricById,
      repairs,
      options,
    );
    primarySeries =
      presetSeriesRes.series.length > 0
        ? presetSeriesRes.series
        : presetSeriesRes.droppedInvalidFilterCount > 0
          ? []
          : assignStableSeriesKeys(DEFAULT_SERIES.map(cloneSeriesRequest));
  } else {
    primarySeries = assignStableSeriesKeys(
      DEFAULT_SERIES.map(cloneSeriesRequest),
    );
  }

  const formulas = repairFormulasList(
    decodedFormulas,
    primarySeries,
    droppedRequestIds,
    unauthorizedRequestIds,
    repairs,
  );
  const scaleMode = normalizeScaleMode(search.scale);
  const gapMode = normalizeGapMode(search.gap);
  const relationship = parseRelationshipParam(search.rel, repairs);

  return {
    seriesRejected,
    panel: {
      id: PANEL_IDS[0],
      ...(matchedStarter && primarySeries.length > 0
        ? { starterId: matchedStarter.id }
        : search.series === undefined && matchedPreset
          ? { presetId: matchedPreset.id }
          : {}),
      series: primarySeries,
      seriesDisplay: search.seriesDisplay,
      facets: search.facets,
      ledger: search.ledger,
      breakdown: search.breakdown,
      ...(formulas ? { formulas } : {}),
      layout: baseLayout,
      trendline: baseTrendline,
      ...(scaleMode ? { scaleMode } : {}),
      ...(gapMode ? { gapMode } : {}),
      ...(relationship ? { relationship } : {}),
    },
  };
}

function repairPanelGranularities(
  panels: readonly ExplorePanelState[],
  baseGranularity: PlotGranularity,
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>,
  repairs: ExploreRepairNotice[],
): ExplorePanelState[] {
  if (metricById.size === 0) return [...panels];
  return panels.map((panel) => {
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

function resolveActivePanelId(
  requestedActive: string | undefined,
  panels: readonly ExplorePanelState[],
  repairs: ExploreRepairNotice[],
): string {
  if (!requestedActive) return panels[0]!.id;
  if (panels.some((p) => p.id === requestedActive)) return requestedActive;
  repairs.push({
    code: "unknown_active_panel",
    message: `Panel "${requestedActive}" was not found in this layout; selected the first panel.`,
  });
  return panels[0]!.id;
}

/**
 * Parse v1, starter/formula, or v2 `ExploreSearch` into typed `ExploreDeskState`,
 * repairing stale presets/starters, unauthorized or unknown metrics/formulas,
 * incompatible intervals, stale active panels, or malformed params.
 */
export function parseExploreSearch(
  search: ExploreSearch,
  presets: readonly PlotPreset[] = PLOT_PRESETS,
  metrics: readonly PlotMetricDescriptor[] = [],
  options?: ParseExploreSearchOptions,
): ExploreDeskState {
  const repairs: ExploreRepairNotice[] = [];
  const metricById = new Map<PlotMetricId, PlotMetricDescriptor>(
    metrics.map((m) => [m.id, m]),
  );
  const starters = options?.starters ?? PLOT_FORMULA_STARTER_BY_ID;

  if (search.v !== undefined && search.v > EXPLORE_URL_VERSION) {
    repairs.push({
      code: "future_url_version",
      message: `Link was created with a newer Explore version (v${search.v}); loaded supported settings.`,
    });
  }

  const { from, to } = parseDateRangeParams(search.from, search.to, repairs);
  const { matchedStarter, decodedFormulas } = decodeSinglePanelStarterContext(
    search,
    from,
    to,
    starters,
    options,
    repairs,
  );
  const matchedPreset = resolveSinglePanelPreset(
    search,
    matchedStarter,
    presets,
    repairs,
  );

  let deskLayout: ExploreDeskLayout = search.desk ?? "focus";
  const baseGranularity: PlotGranularity =
    search.granularity ??
    matchedStarter?.granularity ??
    matchedPreset?.granularity ??
    "month";
  const baseLayout: PlotLayoutMode =
    search.layout ?? matchedStarter?.layout ?? matchedPreset?.layout ?? "auto";
  const baseTrendline: PlotTrendlineMode =
    search.trendline ?? defaultTrendlineForLayout(baseLayout);

  const panelsRes = parsePanelsParam(
    search.panels,
    presets,
    metricById,
    starters,
    options,
    repairs,
  );
  let panels: ExplorePanelState[] = panelsRes.panels;
  let seriesRejected = false;
  if (panelsRes.status === "rejected") {
    panels = [
      {
        id: PANEL_IDS[0],
        series: [],
        layout: baseLayout,
        trendline: baseTrendline,
      },
    ];
  } else if (panels.length === 0) {
    const single = buildSinglePanelFromSearch({
      search,
      matchedStarter,
      matchedPreset,
      decodedFormulas,
      baseLayout,
      baseTrendline,
      presets,
      metricById,
      options,
      repairs,
    });
    panels = [single.panel];
    seriesRejected = single.seriesRejected;
  }

  if (
    panelsRes.status === "ok" &&
    panels.length < expectedPanelCount(deskLayout)
  ) {
    deskLayout = deskLayoutForPanelCount(panels.length);
    repairs.push({
      code: "invalid_panels_param",
      message:
        "Linked layout had fewer panels than requested; adjusted layout to match linked panels.",
    });
  }

  panels = repairPanelGranularities(
    resizeDeskPanels(panels, deskLayout, presets),
    baseGranularity,
    metricById,
    repairs,
  );

  const activePanelId = resolveActivePanelId(search.active, panels, repairs);
  const filtersRes = parseFiltersParam(search.filters, repairs);
  const filters = filtersRes.filters;
  const blocked =
    panelsRes.status === "rejected" ||
    seriesRejected ||
    filtersRes.status === "rejected";
  const baseCompare: PlotCompareMode =
    blocked || isUnboundedAllTime(from, filters)
      ? "none"
      : (search.compare ??
        matchedStarter?.compare ??
        matchedPreset?.compare ??
        "none");
  if (blocked) {
    panels = panels.map((p) => ({
      ...p,
      series: [],
      formulas: undefined,
      presetId: undefined,
      starterId: undefined,
    }));
    repairs.push({
      code: "blocked_report",
      message:
        filtersRes.status === "rejected"
          ? "Report paused. Repair the filters or choose a starter."
          : "Report paused. Repair the link or choose a starter.",
    });
  }
  const overlays = parseOverlaysParam(
    search.overlays,
    options?.allowedOverlays,
    repairs,
  );
  const report = parseReportParam(
    search.report,
    repairs,
    options?.healthAuthorized,
  );

  return {
    version: EXPLORE_URL_VERSION,
    deskLayout,
    panels,
    activePanelId,
    from,
    to,
    granularity:
      panels.length === 1 && panels[0]!.granularity
        ? panels[0]!.granularity
        : baseGranularity,
    compare: baseCompare,
    filters,
    view: search.view ?? "chart",
    overlays: blocked ? [] : overlays,
    ...(!blocked && report !== undefined ? { report } : {}),
    ...(!blocked && search.shippingRows
      ? { shippingRows: search.shippingRows }
      : {}),
    repairs,
  };
}

/**
 * Serialize `ExploreDeskState` back to compact URL search parameters.
 *
 * - Keeps simple single-panel focus links clean and v1-compatible (`preset` / `series`).
 * - Uses `encodeStarterUrlState` for single-panel starter/formula links and omits
 *   starter defaults while preserving custom formulas, stable `seriesKey`,
 *   multi-dimensions, and per-series grouped `filters`.
 * - Preserves explicit `trendline: "none"` on `"lanes"` layouts.
 * - Keeps per-panel `granularity`/`compare` overrides scoped to their panel in
 *   multi-panel layouts without leaking into desk-level params.
 * - Preserves `activePanelId`, swappable panel IDs, `scaleMode`, `gapMode`,
 *   `relationship`, and `report`.
 * - NEVER writes transient highlights, tooltips, or private event payloads.
 */
function serializeMultiPanelEntry(
  p: ExplorePanelState,
  presets: readonly PlotPreset[],
  starters: ReadonlyMap<string, PlotFormulaStarter>,
) {
  const panelStarter = p.starterId ? starters.get(p.starterId) : undefined;
  const panelPreset =
    !panelStarter && p.presetId
      ? presets.find((pr) => pr.id === p.presetId)
      : undefined;

  const matchesStarterSeries =
    Boolean(panelStarter) && isStarterSeriesMatch(p.series, panelStarter!);
  const matchesPresetSeries =
    Boolean(panelPreset) && seriesListsEqual(p.series, panelPreset!.series);
  const matchesStarterFormulas =
    Boolean(panelStarter) && isStarterFormulasMatch(p.formulas, panelStarter!);

  const defaultLayout = panelStarter?.layout ?? panelPreset?.layout ?? "auto";
  const scaleMode = normalizeScaleMode(p.scaleMode);
  const gapMode = normalizeGapMode(p.gapMode);
  const relationship = normalizeRelationshipState(p.relationship);

  return {
    id: p.id,
    seriesDisplay: p.seriesDisplay,
    facets: p.facets,
    ledger: p.ledger,
    breakdown: p.breakdown,
    ...(p.title ? { title: p.title } : {}),
    ...(panelStarter ? { starterId: panelStarter.id } : {}),
    ...(panelPreset ? { presetId: panelPreset.id } : {}),
    ...((!matchesStarterSeries && !matchesPresetSeries) || !p.series.length
      ? {
          series: assignStableSeriesKeys(p.series).map(cloneSeriesRequest),
        }
      : {}),
    ...(!matchesStarterFormulas &&
    ((p.formulas && p.formulas.length > 0) ||
      (panelStarter && panelStarter.formulas.length > 0))
      ? { formulas: (p.formulas ?? []).map(cloneFormulaRequest) }
      : {}),
    ...(p.granularity ? { granularity: p.granularity } : {}),
    ...(p.compare ? { compare: p.compare } : {}),
    ...(p.layout !== defaultLayout ? { layout: p.layout } : {}),
    ...(p.trendline !== defaultTrendlineForLayout(p.layout)
      ? { trendline: p.trendline }
      : {}),
    ...(scaleMode ? { scaleMode } : {}),
    ...(gapMode ? { gapMode } : {}),
    ...(relationship ? { relationship } : {}),
  };
}

function serializeMultiPanelExploreState(
  state: ExploreDeskState,
  presets: readonly PlotPreset[],
  starters: ReadonlyMap<string, PlotFormulaStarter>,
  serializedFilters: string | undefined,
  serializedReport: string | undefined,
): ExploreSearch {
  const deskCompare = isUnboundedAllTime(state.from, state.filters)
    ? "none"
    : state.compare;
  const validActivePanel =
    state.activePanelId &&
    state.panels.some((p) => p.id === state.activePanelId) &&
    state.activePanelId !== state.panels[0]?.id
      ? state.activePanelId
      : undefined;

  const serializedPanels = JSON.stringify(
    state.panels.map((p) => serializeMultiPanelEntry(p, presets, starters)),
  );

  return {
    v: EXPLORE_URL_VERSION,
    from: state.from,
    to: state.to,
    granularity: state.granularity,
    compare: deskCompare !== "none" ? deskCompare : undefined,
    desk: state.deskLayout !== "focus" ? state.deskLayout : undefined,
    active: validActivePanel,
    panels: serializedPanels,
    filters: serializedFilters,
    view: state.view !== "chart" ? state.view : undefined,
    overlays: state.overlays.length > 0 ? state.overlays.join(",") : undefined,
    report: serializedReport,
    shippingRows: state.shippingRows || undefined,
  };
}

export function serializeExploreState(
  state: ExploreDeskState,
  presets: readonly PlotPreset[] = PLOT_PRESETS,
  options?: SerializeExploreStateOptions,
): ExploreSearch {
  const starters = options?.starters ?? PLOT_FORMULA_STARTER_BY_ID;
  const isMultiPanel = state.deskLayout !== "focus" || state.panels.length > 1;
  const primary = state.panels[0]!;

  const hasFilters = state.filters.length > 0;
  const hasOverlays = state.overlays.length > 0;
  const hasCustomView = state.view !== "chart";
  const hasReport = state.report !== undefined;

  const serializedFilters = hasFilters
    ? JSON.stringify(state.filters.map(encodeReportFilter))
    : undefined;

  const serializedReport = hasReport ? JSON.stringify(state.report) : undefined;

  if (isMultiPanel) {
    return serializeMultiPanelExploreState(
      state,
      presets,
      starters,
      serializedFilters,
      serializedReport,
    );
  }

  // Single-panel focus mode.
  const unboundedAllTime = isUnboundedAllTime(state.from, state.filters);
  const primaryGranularity = primary.granularity ?? state.granularity;
  const primaryCompare = unboundedAllTime
    ? "none"
    : (primary.compare ?? state.compare);
  const scaleMode = normalizeScaleMode(primary.scaleMode);
  const gapMode = normalizeGapMode(primary.gapMode);
  const relationship = normalizeRelationshipState(primary.relationship);
  const serializedRel = relationship ? JSON.stringify(relationship) : undefined;
  const explicitTrendline =
    primary.trendline !== defaultTrendlineForLayout(primary.layout)
      ? primary.trendline
      : undefined;

  const hasPanelExtras = Boolean(scaleMode || gapMode || serializedRel);
  const needsV2 =
    hasFilters || hasOverlays || hasCustomView || hasReport || hasPanelExtras;

  const matchedStarter = primary.starterId
    ? starters.get(primary.starterId)
    : undefined;
  const hasCustomFormulas = Boolean(
    primary.formulas && primary.formulas.length > 0,
  );

  // Starter or formula-backed single-panel link via shared starter URL codec.
  if (matchedStarter || hasCustomFormulas) {
    const stablePrimarySeries = assignStableSeriesKeys(primary.series);
    const encoded = encodeStarterUrlState(
      {
        starterId: matchedStarter?.id,
        from: state.from,
        to: state.to,
        granularity: primaryGranularity,
        compare: primaryCompare,
        layout: primary.layout,
        series: stablePrimarySeries.map((s) => ({
          ...(s.seriesKey ? { seriesKey: s.seriesKey } : {}),
          metric: s.metric,
          ...(s.groupBy ? { groupBy: s.groupBy } : {}),
          ...(s.topN !== undefined ? { topN: s.topN } : {}),
        })),
        formulas: primary.formulas,
      },
      starters,
    );

    const seriesMatchesStarter =
      Boolean(matchedStarter) &&
      isStarterSeriesMatch(stablePrimarySeries, matchedStarter!);

    // Preserve full PlotSeriesRequest (including `dimensions`, `filters`, `seriesKey`)
    // whenever the panel's series differ from the starter's defaults.
    const serializedSeries =
      !seriesMatchesStarter || !stablePrimarySeries.length
        ? JSON.stringify(stablePrimarySeries.map(cloneSeriesRequest))
        : undefined;

    return {
      v: needsV2 ? EXPLORE_URL_VERSION : undefined,
      starter: encoded.params.starter,
      from: encoded.params.from,
      to: encoded.params.to,
      granularity: encoded.params.granularity,
      compare: encoded.params.compare,
      layout: encoded.params.layout,
      trendline: explicitTrendline,
      scale: scaleMode,
      gap: gapMode,
      rel: serializedRel,
      seriesDisplay: primary.seriesDisplay,
      facets: primary.facets,
      ledger: primary.ledger,
      breakdown: primary.breakdown,
      series: serializedSeries,
      formula: encoded.params.formula,
      fv: encoded.params.fv,
      filters: serializedFilters,
      view: hasCustomView ? state.view : undefined,
      overlays: hasOverlays ? state.overlays.join(",") : undefined,
      report: serializedReport,
      shippingRows: state.shippingRows || undefined,
    };
  }

  // Legacy v1 preset / custom series single-panel link.
  const matchedPreset = primary.presetId
    ? presets.find((p) => p.id === primary.presetId)
    : undefined;
  const seriesMatchesPreset =
    Boolean(matchedPreset) &&
    seriesListsEqual(primary.series, matchedPreset!.series);
  const defaultCompare: PlotCompareMode =
    seriesMatchesPreset && matchedPreset ? matchedPreset.compare : "none";
  const defaultLayout: PlotLayoutMode =
    seriesMatchesPreset && matchedPreset ? matchedPreset.layout : "auto";

  return {
    v: needsV2 ? EXPLORE_URL_VERSION : undefined,
    preset: seriesMatchesPreset ? primary.presetId : undefined,
    from: state.from,
    to: state.to,
    granularity: primaryGranularity,
    compare: unboundedAllTime
      ? undefined
      : primaryCompare !== defaultCompare
        ? primaryCompare
        : undefined,
    layout: primary.layout !== defaultLayout ? primary.layout : undefined,
    trendline: explicitTrendline,
    scale: scaleMode,
    gap: gapMode,
    rel: serializedRel,
    seriesDisplay: primary.seriesDisplay,
    facets: primary.facets,
    ledger: primary.ledger,
    breakdown: primary.breakdown,
    series:
      !seriesMatchesPreset || !primary.series.length
        ? JSON.stringify(
            assignStableSeriesKeys(primary.series).map(cloneSeriesRequest),
          )
        : undefined,
    filters: serializedFilters,
    view: hasCustomView ? state.view : undefined,
    overlays: hasOverlays ? state.overlays.join(",") : undefined,
    report: serializedReport,
    shippingRows: state.shippingRows || undefined,
  };
}

/** Serialize an `ExploreDeskState` into search params + query string with length diagnostics. */
export function buildExploreLink(
  state: ExploreDeskState,
  presets: readonly PlotPreset[] = PLOT_PRESETS,
  options?: SerializeExploreStateOptions,
): BuiltExploreLink {
  const search = serializeExploreState(state, presets, options);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (value === undefined) continue;
    params.set(
      key,
      typeof value === "object" ? JSON.stringify(value) : String(value),
    );
  }
  const queryString = params.toString();
  const length = queryString.length;
  return {
    search,
    queryString,
    length,
    exceedsRecommendedLength: length > EXPLORE_LINK_RECOMMENDED_MAX_LENGTH,
  };
}

/** Parse a raw URL query string (`?starter=...` or `v=2&desk=...`) into a typed `ExploreDeskState`. */
export function parseExploreQueryString(
  queryString: string,
  presets: readonly PlotPreset[] = PLOT_PRESETS,
  metrics: readonly PlotMetricDescriptor[] = [],
  options?: ParseExploreSearchOptions,
): ExploreDeskState {
  const normalized = queryString.startsWith("?")
    ? queryString.slice(1)
    : queryString;
  const params = new URLSearchParams(normalized);
  const raw: Record<string, unknown> = {};
  for (const [key, value] of params.entries()) {
    if (key === "ledger" || key === "facets" || key === "seriesDisplay") {
      try {
        raw[key] = JSON.parse(value);
      } catch {
        // SILENT: Invalid optional chart presentation resets to defaults without altering data scope.
        raw[key] = undefined;
      }
    } else raw[key] = value;
  }
  const validated = exploreSearchSchema.parse(raw);
  return parseExploreSearch(validated, presets, metrics, options);
}
