import type { CoachingDailyStateOut } from "@cubby/schemas/coaching";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import {
  plotExpenseRowsFiltersSchema,
  SHIPMENT_TIMING_METRIC_BY_ID,
  PLOT_METRIC_BY_ID,
  type ExpensePlotDimension,
  type ExpensePlotMetricId,
  type PlotBucket,
  type PlotDrillTarget,
  type PlotExpenseRowsFilters,
  type PlotExpenseRowsInput,
  type PlotExpenseRowsPathSegment,
  type PlotGranularity,
  type PlotMetricId,
  type PlotSeriesOut,
  type PlotSeriesRequest,
  type PlotShipmentRowsInput,
} from "@cubby/schemas/plot";
import { shortcodeSchema } from "@cubby/schemas/values/shortcode";
import { humanize } from "@cubby/schemas/values/text-case";

import { kgToLb } from "~/lib/body-weight";
import {
  householdDateTime,
  plainDateDaysBetween,
  shiftPlainDate,
} from "~/lib/household-date";

import {
  ASLEEP_STAGE_KEYS,
  normalizeSleepStage,
  requiredSleepEvidenceStages,
  resolveSleepByWakeDate,
  type SleepStageKey,
} from "../sleep-stages";
import type { PlotDrillRange } from "./plot-format";

export const EVIDENCE_PAGE_SIZE = 20;
export const SLEEP_EVIDENCE_FETCH_LIMIT = 200;
export const SLEEP_EVIDENCE_MAX_PAGES = 25;
const EVIDENCE_MAX_COLUMNS = 4;

const ASLEEP_STAGE_SET = new Set<SleepStageKey>(ASLEEP_STAGE_KEYS);

const OTHER_BUCKET = "__other__";
const ROLLUP_BUCKET = "__rollup__";
const DIRECT_PARENT_BUCKET = "__direct__";
const UNKNOWN_CARRIER_KEY = "__unknown_carrier__";

export type ShipmentTimingBasis = PlotShipmentRowsInput["basis"];

const EXPENSE_METRIC_IDS = new Set<string>([
  "expense.spending_net",
  "expense.spending_gross",
  "expense.spending_credits",
  "expense.spending_cumulative",
  "expense.spending_count",
]);

const EXPENSE_DIMENSIONS = new Set<string>([
  "spendingCategory",
  "vendor",
  "project",
  "costType",
  "trade",
  "beneficiary",
  "funder",
]);

type HealthPlotMetricId = Extract<PlotMetricId, `health.${string}`>;
export type CoachingPlotMetricId = Extract<PlotMetricId, `coaching.${string}`>;

const HEALTH_METRIC_TO_HK_TYPE: Record<HealthPlotMetricId, string> = {
  "health.sleep_duration": "HKCategoryTypeIdentifierSleepAnalysis",
  "health.sleep_stages": "HKCategoryTypeIdentifierSleepAnalysis",
  "health.steps": "HKQuantityTypeIdentifierStepCount",
  "health.active_energy": "HKQuantityTypeIdentifierActiveEnergyBurned",
  "health.resting_hr": "HKQuantityTypeIdentifierRestingHeartRate",
  "health.sleeping_hr": "HKQuantityTypeIdentifierHeartRate",
  "health.hrv": "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
  "health.exercise_minutes": "HKQuantityTypeIdentifierAppleExerciseTime",
  "health.body_fat": "HKQuantityTypeIdentifierBodyFatPercentage",
  "health.bmi": "HKQuantityTypeIdentifierBodyMassIndex",
  "health.lean_body_mass": "HKQuantityTypeIdentifierLeanBodyMass",
};

const HEALTH_HK_TYPE_LABELS: Record<string, string> = {
  HKCategoryTypeIdentifierSleepAnalysis: "Sleep analysis",
  HKQuantityTypeIdentifierStepCount: "Steps",
  HKQuantityTypeIdentifierActiveEnergyBurned: "Active energy",
  HKQuantityTypeIdentifierRestingHeartRate: "Resting heart rate",
  HKQuantityTypeIdentifierHeartRate: "Heart rate",
  HKQuantityTypeIdentifierHeartRateVariabilitySDNN: "HRV (SDNN)",
  HKQuantityTypeIdentifierAppleExerciseTime: "Exercise minutes",
  HKQuantityTypeIdentifierBodyFatPercentage: "Body fat %",
  HKQuantityTypeIdentifierBodyMassIndex: "Body mass index",
  HKQuantityTypeIdentifierLeanBodyMass: "Lean body mass",
};

const COACHING_METRIC_IDS = new Set<string>([
  "coaching.trend_weight",
  "coaching.scale_weight",
  "coaching.expenditure",
  "coaching.intake",
  "coaching.protein",
  "coaching.carbs",
  "coaching.fat",
  "coaching.fiber",
]);

const MAX_COACHING_EVIDENCE_DAYS = 3650;

/** Minimal field shape needed for selecting compact evidence table columns. */
export interface EvidenceFieldCandidate {
  key: string;
  label: string;
  kind: string;
  reference: { readonly entity: string } | null;
  display: {
    list: boolean;
    listHidden?: boolean;
    listOrder?: number | null;
    columnId?: string | null;
    multiline?: boolean;
    prose?: boolean;
    format?: string | null;
  };
}

export interface EvidencePageSummary {
  pageIndex: number;
  pageCount: number;
  start: number;
  end: number;
  hasPrev: boolean;
  hasNext: boolean;
}

export interface EvidenceTimeBasis {
  label: string;
  detail?: string;
}

export interface EvidenceScopeChip {
  key: string;
  label: string;
  value: string;
  /** Optional entity reference so the inspector can render an `<EntityRefLink />`. */
  entityRef?: {
    entity: "spendingCategory" | "vendor" | "project" | "ledgerParty";
    id: string;
  };
}

type PlotEvidenceExpenseInputBase = Omit<
  PlotExpenseRowsInput,
  "mode" | "page" | "pageSize" | "sortBy" | "sortDirection"
>;

type PlotEvidenceShipmentInputBase = Omit<
  PlotShipmentRowsInput,
  "inclusion" | "exclusionReason" | "sortBy" | "sortDir" | "page" | "pageSize"
>;

export interface SleepEvidenceWindow {
  /** Inclusive first wake date (`YYYY-MM-DD`). */
  dateFrom: string;
  /** Inclusive last wake date (`YYYY-MM-DD`). */
  dateTo: string;
  /** Inclusive wake-window start (`18:00` on `dateFrom - 1` in household TZ). */
  start: string;
  /** Exclusive wake-window end (`18:00` on `dateTo` in household TZ). */
  end: string;
}

export interface RawHealthReadingSample {
  uuid: string;
  start: string;
  end: string;
  source: string;
  label?: string | null;
  value: number | null;
  unit: string | null;
  parts: number;
}

export interface ClippedSleepEvidenceRow<
  T extends RawHealthReadingSample = RawHealthReadingSample,
> {
  /** Stable unique key for this resolved segment. */
  key: string;
  /** Wake date (`YYYY-MM-DD`) this resolved segment contributes to. */
  wakeDate: string;
  /** Primary contributing sample (first winning sample for this segment). */
  sample: T;
  /** All winning samples covering this resolved segment. */
  samples: readonly T[];
  /** Distinct non-empty source names across `samples`. */
  sources: readonly string[];
  stage: SleepStageKey;
  clippedStart: string;
  clippedEnd: string;
  clippedDurationMs: number;
  rawDurationMs: number;
  clippedAtStart: boolean;
  clippedAtEnd: boolean;
  isClipped: boolean;
  /** True when a higher-priority overlapping stage trimmed this segment. */
  isOverlapTrimmed: boolean;
  /** True when multiple overlapping samples of the same stage were unioned. */
  isMergedOverlap: boolean;
}

export type PlotEvidencePlan =
  | {
      kind: "expense_rows";
      input: PlotEvidenceExpenseInputBase;
      effectiveRange: PlotDrillRange;
      isCumulative: boolean;
      cumulativeThrough: string | null;
      timeBasis: EvidenceTimeBasis;
      otherExcludedCount: number;
      scopeFilters: PlotExpenseRowsFilters;
      drill: PlotDrillTarget | null;
      listUnavailableReason: string | null;
    }
  | {
      kind: "shipment_rows";
      input: PlotEvidenceShipmentInputBase;
      basis: ShipmentTimingBasis;
      unit: "days" | "hours";
      timeBasis: EvidenceTimeBasis;
      carrierLabel: string;
      isOther: boolean;
      excludedCarrierCount: number;
      listUnavailableReason: string;
    }
  | {
      kind: "health_readings";
      metric: HealthPlotMetricId;
      input: {
        member?: LedgerPartyShortcode;
        type: string;
        from: string;
        before: string;
        overlapLabels?: string[];
        limit: number;
      };
      typeLabel: string;
      sleepStageKey: string | null;
      /** Exact wake-date aggregation window for sleep metrics; null for calendar-day metrics. */
      sleepWindow: SleepEvidenceWindow | null;
      effectiveRange: PlotDrillRange;
      timeBasis: EvidenceTimeBasis;
    }
  | {
      kind: "coaching_days";
      metric: CoachingPlotMetricId;
      input: {
        memberId?: LedgerPartyShortcode;
        asOfDate: string;
        rangeDays: number;
      };
      effectiveRange: PlotDrillRange;
      timeBasis: EvidenceTimeBasis;
    }
  | {
      kind: "entity_drill";
      drill: PlotDrillTarget;
      effectiveRange: PlotDrillRange;
      timeBasis: EvidenceTimeBasis;
    }
  | {
      kind: "unavailable";
      timeBasis: EvidenceTimeBasis;
      reason: string;
    };

export interface ResolvePlotEvidencePlanInput {
  series: PlotSeriesOut;
  bucket: PlotBucket | null;
  range: PlotDrillRange;
  windowRange?: PlotDrillRange;
  granularity?: PlotGranularity;
  siblingSeries?: readonly PlotSeriesOut[];
  requestFilters?: ResolvedSeriesRequestFilters;
}

const SKIPPED_KEYS = new Set([
  "id",
  "name",
  "title",
  "notes",
  "description",
  "body",
  "image",
  "imageUrl",
  "thumbnail",
]);

function fieldPriority(field: EvidenceFieldCandidate): number {
  if (field.kind === "date" || field.kind === "dateRange") return 0;
  if (field.kind === "number") return 1;
  if (field.reference !== null) return 2;
  if (field.kind === "enum") return 3;
  if (field.kind === "timestamp") return 4;
  if (field.kind === "boolean") return 5;
  if (field.kind === "text") return 6;
  return 7;
}

/**
 * Pick up to `maxColumns` high-signal typed fields from an entity's metadata
 * for the evidence inspector table. The primary record column (`EntityRefLink`)
 * is rendered separately, so identity and heavy prose/json fields are omitted.
 */
export function selectEvidenceColumns<T extends EvidenceFieldCandidate>(
  fields: readonly T[],
  options?: {
    maxColumns?: number;
    /** Optional filter column IDs active in the drill (prioritized if visible). */
    activeFilterIds?: ReadonlySet<string>;
  },
): T[] {
  const maxColumns = options?.maxColumns ?? EVIDENCE_MAX_COLUMNS;
  const activeFilterIds = options?.activeFilterIds;

  const eligible = fields
    .map((field, index) => ({ field, index }))
    .filter(({ field }) => {
      if (!field.display.list || field.display.listHidden) return false;
      if (SKIPPED_KEYS.has(field.key)) return false;
      if (field.kind === "json" || field.kind === "identifier") return false;
      if (field.display.multiline || field.display.prose) return false;
      return true;
    });

  eligible.sort((left, right) => {
    const leftOrder = left.field.display.listOrder ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = right.field.display.listOrder ?? Number.MAX_SAFE_INTEGER;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;

    const leftActive = activeFilterIds?.has(
      left.field.display.columnId ?? left.field.key,
    )
      ? 0
      : 1;
    const rightActive = activeFilterIds?.has(
      right.field.display.columnId ?? right.field.key,
    )
      ? 0
      : 1;
    if (leftActive !== rightActive) return leftActive - rightActive;

    const leftPriority = fieldPriority(left.field);
    const rightPriority = fieldPriority(right.field);
    if (leftPriority !== rightPriority) return leftPriority - rightPriority;

    return left.index - right.index;
  });

  return eligible.slice(0, maxColumns).map(({ field }) => field);
}

/** Numeric / monetary / duration columns align right with tabular numerals. */
export function isRightAlignedEvidenceField(
  field: Pick<EvidenceFieldCandidate, "kind" | "display">,
): boolean {
  if (field.kind === "number") return true;
  const fmt = field.display.format;
  return (
    fmt === "currency" ||
    fmt === "cents" ||
    fmt === "percent" ||
    fmt === "number"
  );
}

/** Compute display bounds and prev/next availability for a paged evidence table. */
export function computeEvidencePageSummary(opts: {
  pageIndex: number;
  pageSize: number;
  itemCount: number;
  totalCount: number | null;
}): EvidencePageSummary {
  const safePageSize = Math.max(1, opts.pageSize);
  const safePageIndex = Math.max(0, opts.pageIndex);
  const start = opts.itemCount > 0 ? safePageIndex * safePageSize + 1 : 0;
  const end =
    opts.itemCount > 0 ? safePageIndex * safePageSize + opts.itemCount : 0;
  const pageCount =
    opts.totalCount !== null
      ? Math.max(1, Math.ceil(opts.totalCount / safePageSize))
      : opts.itemCount >= safePageSize
        ? safePageIndex + 2
        : safePageIndex + 1;
  const hasPrev = safePageIndex > 0;
  const hasNext =
    opts.totalCount !== null
      ? end < opts.totalCount
      : opts.itemCount >= safePageSize;
  return {
    pageIndex: safePageIndex,
    pageCount,
    start,
    end,
    hasPrev,
    hasNext,
  };
}

/** Step the active keyboard row index within `[0, count - 1]`. */
export function stepEvidenceRowIndex(
  current: number | null,
  direction: 1 | -1,
  count: number,
): number | null {
  if (count <= 0) return null;
  if (current === null) return direction === 1 ? 0 : count - 1;
  return Math.max(0, Math.min(count - 1, current + direction));
}

function isExpensePlotMetric(
  metric: PlotMetricId,
): metric is ExpensePlotMetricId {
  return EXPENSE_METRIC_IDS.has(metric);
}

function isExpensePlotDimension(
  dimension: string,
): dimension is ExpensePlotDimension {
  return EXPENSE_DIMENSIONS.has(dimension);
}

function isHealthPlotMetric(
  metric: PlotMetricId,
): metric is HealthPlotMetricId {
  return Object.hasOwn(HEALTH_METRIC_TO_HK_TYPE, metric);
}

function isCoachingPlotMetric(
  metric: PlotMetricId,
): metric is CoachingPlotMetricId {
  return COACHING_METRIC_IDS.has(metric);
}

export interface CoachingEvidenceObservation {
  value: number | null;
  provenance: string;
  excludedReason: string | null;
}

/** Extract the plotted value and source provenance from a `CoachingDailyStateOut` row. */
export function extractCoachingEvidenceObservation(
  metric: CoachingPlotMetricId,
  day: CoachingDailyStateOut,
): CoachingEvidenceObservation {
  switch (metric) {
    case "coaching.trend_weight":
      return {
        value: day.trendWeightKg == null ? null : kgToLb(day.trendWeightKg),
        provenance: day.weightSource
          ? `Trend (${humanize(day.weightSource)})`
          : "Modeled trend",
        excludedReason: null,
      };
    case "coaching.scale_weight":
      return {
        value: day.scaleWeightKg == null ? null : kgToLb(day.scaleWeightKg),
        provenance: day.weightSource
          ? humanize(day.weightSource)
          : "No weigh-in",
        excludedReason: null,
      };
    case "coaching.expenditure":
      return {
        value: day.expenditureKcal,
        provenance: day.isHeld
          ? `Held (${day.holdReason ? humanize(day.holdReason) : "hold"})`
          : `${humanize(day.expenditureStatus)} · ${humanize(day.confidence)}`,
        excludedReason: null,
      };
    case "coaching.intake":
    case "coaching.protein":
    case "coaching.carbs":
    case "coaching.fat":
    case "coaching.fiber": {
      const complete =
        day.dayCompleteness === "complete" || day.dayCompleteness === "fasting";
      const raw =
        metric === "coaching.intake"
          ? day.intakeKcal
          : metric === "coaching.protein"
            ? day.intakeProteinG
            : metric === "coaching.carbs"
              ? day.intakeCarbsG
              : metric === "coaching.fat"
                ? day.intakeFatG
                : day.intakeFiberG;
      const sourceText = day.intakeSource
        ? humanize(day.intakeSource)
        : humanize(day.dayCompleteness);
      return {
        value: complete ? raw : null,
        provenance: day.hasEstimates
          ? `${sourceText} (includes estimates)`
          : sourceText,
        excludedReason: complete
          ? null
          : `${humanize(day.dayCompleteness)} day (excluded from intake average)`,
      };
    }
  }
}

function resolveShipmentTimingBasis(
  metric: PlotMetricId,
): ShipmentTimingBasis | null {
  return SHIPMENT_TIMING_METRIC_BY_ID.get(metric)?.basis ?? null;
}

/**
 * Whether `PlotEvidenceInspector` can open underlying evidence for `series`
 * (via specialized expense, shipment-timing, health, or coaching reads,
 * including `Other` remainders, or via a generic `series.drill` target).
 */
export function canInspectPlotSeries(series: PlotSeriesOut): boolean {
  if (isExpensePlotMetric(series.metric)) {
    const path = series.path;
    if (!path || path.length === 0) return true;
    return path.every((seg) => isExpensePlotDimension(seg.dimension));
  }
  if (resolveShipmentTimingBasis(series.metric) !== null) {
    return true;
  }
  if (
    isHealthPlotMetric(series.metric) ||
    isCoachingPlotMetric(series.metric)
  ) {
    return true;
  }
  return Boolean(series.drill);
}

export function shipmentBasisDisplay(basis: ShipmentTimingBasis): {
  title: string;
  shortLabel: string;
  startColumnLabel: string;
} {
  switch (basis) {
    case "order":
      return {
        title: "Order to package delivery",
        shortLabel: "Order → delivery",
        startColumnLabel: "Order date",
      };
    case "notice":
      return {
        title: "Shipping notice to delivery",
        shortLabel: "Notice → delivery",
        startColumnLabel: "Dispatch notice",
      };
    case "carrier":
      return {
        title: "Verified carrier transit",
        shortLabel: "Carrier scan → delivery",
        startColumnLabel: "Carrier scan",
      };
  }
}

const SHIPMENT_EXCLUSION_LABELS: Record<string, string> = {
  missing_purchase_link: "Missing purchase link",
  multiple_order_dates: "Multiple order dates on shipment",
  notification_only_delivery: "Notification-only delivery",
  conflicting_delivery_dates: "Conflicting delivery dates",
  conflicting_delivery_times: "Conflicting delivery timestamps",
  undatable_delivery: "Undated delivery observation",
  coarse_delivery_time: "Delivery lacks exact timestamp",
  label_only: "Label created only (no dispatch)",
  missing_dispatch_notice: "Missing dispatch notice",
  missing_carrier_possession: "Missing carrier acceptance scan",
  conflicting_possession_time: "Conflicting carrier acceptance time",
  coarse_possession_time: "Carrier scan lacks exact timestamp",
  negative_duration: "Reversed dates (negative elapsed)",
};

export function formatShipmentExclusionReason(reason: string): string {
  return SHIPMENT_EXCLUSION_LABELS[reason] ?? humanize(reason);
}

export function describeEvidenceTimeBasis(
  metric: PlotMetricId,
  drill?: PlotDrillTarget | null,
): EvidenceTimeBasis {
  if (metric === "expense.spending_cumulative") {
    return {
      label: "Expense date (cumulative)",
      detail: "Running total from window start through the selected date.",
    };
  }
  if (isExpensePlotMetric(metric)) {
    return { label: "Expense date" };
  }
  const shipmentBasis = resolveShipmentTimingBasis(metric);
  if (shipmentBasis === "order") {
    return {
      label: "Delivery date (household calendar)",
      detail: "Purchase date to confirmed package delivery day.",
    };
  }
  if (shipmentBasis === "notice") {
    return {
      label: "Delivery date (household calendar)",
      detail: "First qualifying dispatch notice to confirmed delivery day.",
    };
  }
  if (shipmentBasis === "carrier") {
    return {
      label: "Delivery date (household calendar)",
      detail: "Verified carrier acceptance timestamp to delivery timestamp.",
    };
  }
  if (metric === "shipment.count") {
    return { label: "Activity date" };
  }
  if (metric === "health.sleep_duration" || metric === "health.sleep_stages") {
    return {
      label: "Wake date (18:00–18:00 household window)",
      detail:
        "Overlapping sleep intervals ending that morning in household time.",
    };
  }
  if (metric === "health.sleeping_hr") {
    return {
      label: "Wake date (18:00–18:00 household window)",
      detail:
        "All heart rate readings in the window. The average uses only the ones taken while asleep.",
    };
  }
  if (isHealthPlotMetric(metric)) {
    return {
      label: "Health reading date (household calendar)",
      detail: "Synced HealthKit readings recorded in household time.",
    };
  }
  if (isCoachingPlotMetric(metric)) {
    return {
      label: "Coaching day (household calendar)",
      detail:
        "Daily coaching state from observed weigh-ins and logged nutrition.",
    };
  }
  if (drill?.dateFilterId) {
    return { label: humanize(drill.dateFilterId) };
  }
  return { label: "Plotted period" };
}

export type ResolvedSeriesRequestFilters =
  | (Omit<NonNullable<PlotSeriesRequest["filters"]>, "attributionRole"> & {
      attributionRole?: "beneficiary" | "funder" | "both";
    })
  | undefined;

/**
 * Find the originating `PlotSeriesRequest["filters"]` matching a series
 * `requestId`, preserving `attributionRole` (`"funder"` or `"both"`) when a
 * funder-grouped or mixed beneficiary × funder request has no explicit party
 * filter so rollup/intermediate drills do not drop guest exclusion on an axis.
 */
export function findRequestFiltersForSeries(
  requests: readonly PlotSeriesRequest[] | undefined,
  requestId: string,
): ResolvedSeriesRequestFilters {
  if (!requests || requests.length === 0) return undefined;
  const match = requests.find(
    (req, index) => (req.seriesKey ?? `s${index}`) === requestId,
  );
  if (!match) return undefined;
  const reqDimensions =
    match.dimensions && match.dimensions.length > 0
      ? match.dimensions
      : match.groupBy
        ? [match.groupBy]
        : [];
  const hasBeneficiaryAxis =
    reqDimensions.includes("beneficiary") ||
    Boolean(match.filters?.beneficiaries?.length);
  const hasFunderAxis =
    reqDimensions.includes("funder") || Boolean(match.filters?.funders?.length);
  if (hasBeneficiaryAxis && hasFunderAxis) {
    return {
      ...match.filters,
      attributionRole: "both",
    };
  }
  const funderOnlyRequest =
    hasFunderAxis &&
    !hasBeneficiaryAxis &&
    !match.filters?.funders?.length &&
    !match.filters?.attributionRole;
  if (!funderOnlyRequest) return match.filters;
  return {
    ...match.filters,
    attributionRole: "funder",
  };
}

/**
 * Collect the exact kept/reserved sibling keys at `depth = parentPath.length`
 * so `Other` complement membership is reproducibly proven to `plot.expenseRows`.
 */
export function collectExpenseOtherExcludedKeys(
  siblings: readonly PlotSeriesOut[] | undefined,
  requestId: string,
  parentPath: ReadonlyArray<{ dimension: string; key: string }>,
  dimension: ExpensePlotDimension,
): string[] {
  if (!siblings || siblings.length === 0) return [];
  const depth = parentPath.length;
  const excluded = new Set<string>();

  for (const candidate of siblings) {
    if (candidate.requestId !== requestId) continue;
    const path = candidate.path;
    if (!path || path.length <= depth) continue;

    let prefixMatches = true;
    for (let i = 0; i < depth; i++) {
      if (
        path[i]?.dimension !== parentPath[i]?.dimension ||
        path[i]?.key !== parentPath[i]?.key
      ) {
        prefixMatches = false;
        break;
      }
    }
    if (!prefixMatches) continue;

    const seg = path[depth];
    if (!seg || seg.dimension !== dimension) continue;
    if (seg.key === OTHER_BUCKET || seg.key === ROLLUP_BUCKET) continue;
    excluded.add(seg.key);
  }

  return [...excluded].sort((a, b) => a.localeCompare(b));
}

function buildExpenseRowsPath(
  series: PlotSeriesOut,
  siblings: readonly PlotSeriesOut[] | undefined,
):
  | {
      ok: true;
      path: PlotExpenseRowsPathSegment[] | undefined;
      otherExcludedCount: number;
    }
  | { ok: false; reason: string } {
  const rawPath = series.path;
  if (!rawPath || rawPath.length === 0) {
    return { ok: true, path: undefined, otherExcludedCount: 0 };
  }

  const segments: PlotExpenseRowsPathSegment[] = [];
  let otherExcludedCount = 0;

  for (let depth = 0; depth < rawPath.length; depth++) {
    const seg = rawPath[depth]!;
    if (!isExpensePlotDimension(seg.dimension)) {
      return {
        ok: false,
        reason: `Dimension "${humanize(seg.dimension)}" is not supported by expense allocation drills.`,
      };
    }

    if (seg.key === OTHER_BUCKET) {
      const parentPath = rawPath.slice(0, depth);
      const excludedKeys = collectExpenseOtherExcludedKeys(
        siblings,
        series.requestId,
        parentPath,
        seg.dimension,
      );
      if (excludedKeys.length === 0) {
        return {
          ok: false,
          reason:
            "Cannot prove which groups are excluded from Other without the sibling series from this chart. Select a named group or reload the chart.",
        };
      }
      otherExcludedCount += excludedKeys.length;
      segments.push({
        dimension: seg.dimension,
        key: OTHER_BUCKET,
        excludedKeys,
      });
    } else {
      segments.push({
        dimension: seg.dimension,
        key: seg.key,
      });
    }
  }

  return { ok: true, path: segments, otherExcludedCount };
}

function firstSingleFilterString(
  value: string | readonly string[] | boolean | undefined,
): string | undefined {
  if (typeof value === "string" && value !== FILTER_NONE) return value;
  if (Array.isArray(value) && value.length === 1 && value[0] !== FILTER_NONE) {
    return value[0];
  }
  return undefined;
}

function joinFilterValues(
  value: string | readonly string[] | boolean | undefined,
): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (Array.isArray(value) && value.length > 0) return value.join(",");
  return undefined;
}

/**
 * Resolve `PlotExpenseRowsFilters` from explicit request filters if provided,
 * otherwise infer base scope from the grand-total rollup (or ungrouped) drill.
 */
export function inferExpenseRowsFilters(
  series: PlotSeriesOut,
  siblings: readonly PlotSeriesOut[] | undefined,
  explicitFilters?: ResolvedSeriesRequestFilters,
): PlotExpenseRowsFilters {
  if (explicitFilters) {
    const candidate: Record<string, unknown> = {};
    if (explicitFilters.spendingCategoryParent !== undefined) {
      candidate.spendingCategoryParent = explicitFilters.spendingCategoryParent;
    }
    if (explicitFilters.spendingCategory !== undefined) {
      candidate.spendingCategory = explicitFilters.spendingCategory;
    }
    if (explicitFilters.vendor !== undefined) {
      candidate.vendor = explicitFilters.vendor;
    }
    if (explicitFilters.project !== undefined) {
      candidate.project = explicitFilters.project;
    }
    if (explicitFilters.costType !== undefined) {
      candidate.costType = explicitFilters.costType;
    }
    if (explicitFilters.lineKind !== undefined) {
      candidate.lineKind = explicitFilters.lineKind;
    }
    if (explicitFilters.includeFuture !== undefined) {
      candidate.includeFuture = explicitFilters.includeFuture;
    }
    if (explicitFilters.beneficiaries !== undefined) {
      candidate.beneficiaries = explicitFilters.beneficiaries;
    }
    if (explicitFilters.funders !== undefined) {
      candidate.funders = explicitFilters.funders;
    }
    if (explicitFilters.attributionRole !== undefined) {
      candidate.attributionRole = explicitFilters.attributionRole;
    }
    if (explicitFilters.effectiveHouseholdSplit !== undefined) {
      candidate.effectiveHouseholdSplit =
        explicitFilters.effectiveHouseholdSplit;
    }
    if (Object.keys(candidate).length === 0) return undefined;
    const parsed = plotExpenseRowsFiltersSchema.safeParse(candidate);
    return parsed.success ? parsed.data : undefined;
  }

  const sameRequest = siblings?.filter(
    (candidate) => candidate.requestId === series.requestId,
  );
  const baseDrill =
    sameRequest?.find(
      (candidate) =>
        candidate.role === "rollup" &&
        (!candidate.path || candidate.path.length === 0) &&
        candidate.drill?.entity === "expense",
    )?.drill ??
    (!series.path?.length && series.drill?.entity === "expense"
      ? series.drill
      : null);

  const directParentSibling = sameRequest?.find(
    (candidate) =>
      candidate.path?.some(
        (seg) =>
          seg.dimension === "spendingCategory" &&
          seg.key === DIRECT_PARENT_BUCKET,
      ) && candidate.drill?.entity === "expense",
  );

  const candidate: Record<string, unknown> = {};

  if (directParentSibling?.drill) {
    const parentId = firstSingleFilterString(
      directParentSibling.drill.filters.find(
        (f) => f.id === "spendingCategoryId",
      )?.value,
    );
    if (parentId) {
      candidate.spendingCategoryParent = parentId;
    }
  }

  if (baseDrill) {
    const byId = new Map(baseDrill.filters.map((f) => [f.id, f.value]));
    const catId = firstSingleFilterString(byId.get("spendingCategoryId"));
    if (catId && !candidate.spendingCategoryParent) {
      const groupedByCategory =
        series.path?.some((seg) => seg.dimension === "spendingCategory") ??
        false;
      if (groupedByCategory) {
        candidate.spendingCategoryParent = catId;
      } else {
        candidate.spendingCategory = catId;
      }
    }
    const vendorId = firstSingleFilterString(byId.get("purchaseId"));
    if (vendorId) candidate.vendor = vendorId;

    const projectId = firstSingleFilterString(byId.get("projectId"));
    if (projectId) candidate.project = projectId;

    const costType = joinFilterValues(byId.get("costType"));
    if (costType) candidate.costType = costType;

    const lineKind = joinFilterValues(byId.get("lineKind"));
    if (lineKind) candidate.lineKind = lineKind;

    if (byId.get("future") !== false) {
      candidate.includeFuture = true;
    }
  }

  const hasFunderSibling = sameRequest?.some((s) =>
    s.path?.some((seg) => seg.dimension === "funder"),
  );
  const hasBeneficiarySibling = sameRequest?.some((s) =>
    s.path?.some((seg) => seg.dimension === "beneficiary"),
  );
  if (hasFunderSibling && hasBeneficiarySibling) {
    candidate.attributionRole = "both";
  } else if (hasFunderSibling && !hasBeneficiarySibling) {
    candidate.attributionRole = "funder";
  }

  if (Object.keys(candidate).length === 0) return undefined;
  const parsed = plotExpenseRowsFiltersSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

function resolveShipmentCarrierScope(
  series: PlotSeriesOut,
  siblings: readonly PlotSeriesOut[] | undefined,
  explicitFilters?: ResolvedSeriesRequestFilters,
):
  | {
      ok: true;
      carrier?: string;
      excludeCarriers?: string[];
      carrierLabel: string;
      isOther: boolean;
      excludedCarrierCount: number;
    }
  | { ok: false; reason: string } {
  const pathKey = series.path?.[0]?.key;
  const key = pathKey ?? series.breakdownKey;

  if (series.role === "rollup" || !key || key === ROLLUP_BUCKET) {
    if (explicitFilters?.carrier) {
      return {
        ok: true,
        carrier: explicitFilters.carrier,
        carrierLabel: explicitFilters.carrier,
        isOther: false,
        excludedCarrierCount: 0,
      };
    }
    return {
      ok: true,
      carrierLabel: "All carriers",
      isOther: false,
      excludedCarrierCount: 0,
    };
  }

  if (series.role === "unresolved" || key === UNKNOWN_CARRIER_KEY) {
    return {
      ok: true,
      carrier: UNKNOWN_CARRIER_KEY,
      carrierLabel: series.breakdownLabel ?? "Unknown carrier",
      isOther: false,
      excludedCarrierCount: 0,
    };
  }

  if (series.role === "other" || key === OTHER_BUCKET) {
    const excluded = new Set<string>();
    for (const candidate of siblings ?? []) {
      if (candidate.requestId !== series.requestId) continue;
      if (candidate.role !== "named") continue;
      const candidateKey = candidate.path?.[0]?.key ?? candidate.breakdownKey;
      if (
        candidateKey &&
        candidateKey !== OTHER_BUCKET &&
        candidateKey !== UNKNOWN_CARRIER_KEY &&
        candidateKey !== ROLLUP_BUCKET
      ) {
        excluded.add(candidateKey);
      }
    }
    const excludeCarriers = [...excluded].sort((a, b) => a.localeCompare(b));
    if (excludeCarriers.length === 0) {
      return {
        ok: false,
        reason:
          "Cannot prove which carriers are excluded from Other without the sibling carrier series from this chart. Select a named carrier instead.",
      };
    }
    return {
      ok: true,
      carrier: OTHER_BUCKET,
      excludeCarriers,
      carrierLabel: series.breakdownLabel ?? "Other",
      isOther: true,
      excludedCarrierCount: excludeCarriers.length,
    };
  }

  return {
    ok: true,
    carrier: key,
    carrierLabel: series.breakdownLabel ?? series.label,
    isOther: false,
    excludedCarrierCount: 0,
  };
}

function describeUnavailableDrillReason(series: PlotSeriesOut): string {
  if (series.role === "other") {
    return "Other combines the remaining groups outside the top N. A generic list filter cannot express an exact complement — select a named group or the total series to open matching records.";
  }
  const descriptor = PLOT_METRIC_BY_ID.get(series.metric);
  if (descriptor?.requiresHealthAccess) {
    return "This measure is computed from synced health or coaching readings, so there is no browsable record list behind it.";
  }
  if (descriptor?.source === "ai") {
    return "This measure aggregates model usage telemetry and does not map to a single entity list.";
  }
  return "This slice cannot be expressed as a single filtered entity list. Select a named group or narrow the breakdown to inspect records.";
}

/**
 * Resolve the exact evidence strategy for an inspected plot selection.
 * Never falls back to a broader generic entity list when an exact slice
 * (such as `Other` or delivery-cohort shipment timing) cannot be expressed.
 */
export function resolvePlotEvidencePlan(
  input: ResolvePlotEvidencePlanInput,
): PlotEvidencePlan {
  const {
    series,
    bucket,
    range,
    windowRange,
    granularity,
    siblingSeries,
    requestFilters,
  } = input;
  const timeBasis = describeEvidenceTimeBasis(series.metric, series.drill);

  if (isExpensePlotMetric(series.metric)) {
    const isCumulative = series.metric === "expense.spending_cumulative";
    const windowStart = windowRange?.start ?? range.start;
    const effectiveRange: PlotDrillRange = isCumulative
      ? {
          start: windowStart,
          end: range.end >= windowStart ? range.end : windowStart,
        }
      : range;

    const pathResult = buildExpenseRowsPath(series, siblingSeries);
    if (!pathResult.ok) {
      return {
        kind: "unavailable",
        timeBasis,
        reason: pathResult.reason,
      };
    }

    const scopeFilters = inferExpenseRowsFilters(
      series,
      siblingSeries,
      requestFilters,
    );

    const useServerBucket = Boolean(
      !isCumulative && bucket && granularity && windowRange,
    );
    const expenseInput: PlotEvidenceExpenseInputBase = {
      metric: series.metric,
      dateFrom: useServerBucket ? windowRange!.start : effectiveRange.start,
      dateTo: useServerBucket ? windowRange!.end : effectiveRange.end,
      ...(useServerBucket
        ? { bucketKey: bucket!.key, granularity }
        : undefined),
      ...(scopeFilters ? { filters: scopeFilters } : undefined),
      ...(pathResult.path ? { path: pathResult.path } : undefined),
    };

    const listUnavailableReason = series.drill
      ? null
      : pathResult.otherExcludedCount > 0
        ? `Other excludes ${pathResult.otherExcludedCount} kept or reserved group${pathResult.otherExcludedCount === 1 ? "" : "s"}, which a plain Expense list filter cannot express. Inspect the exact rows above or select a named group to open in the Expense list.`
        : "A plain Expense list filter cannot express this slice directly. Inspect the exact contributing rows above.";

    return {
      kind: "expense_rows",
      input: expenseInput,
      effectiveRange,
      isCumulative,
      cumulativeThrough: isCumulative ? effectiveRange.end : null,
      timeBasis,
      otherExcludedCount: pathResult.otherExcludedCount,
      scopeFilters,
      drill: series.drill,
      listUnavailableReason,
    };
  }

  const timingBasis = resolveShipmentTimingBasis(series.metric);
  if (timingBasis) {
    const carrierScope = resolveShipmentCarrierScope(
      series,
      siblingSeries,
      requestFilters,
    );
    if (!carrierScope.ok) {
      return {
        kind: "unavailable",
        timeBasis,
        reason: carrierScope.reason,
      };
    }

    return {
      kind: "shipment_rows",
      input: {
        dateFrom: range.start,
        dateTo: range.end,
        basis: timingBasis,
        ...(carrierScope.carrier ? { carrier: carrierScope.carrier } : {}),
        ...(carrierScope.excludeCarriers
          ? { excludeCarriers: carrierScope.excludeCarriers }
          : {}),
      },
      basis: timingBasis,
      unit: timingBasis === "carrier" ? "hours" : "days",
      timeBasis,
      carrierLabel: carrierScope.carrierLabel,
      isOther: carrierScope.isOther,
      excludedCarrierCount: carrierScope.excludedCarrierCount,
      listUnavailableReason:
        "Shipment timing cohorts group by confirmed delivery date, while the Shipment list filters by activity date. Inspect exact contributing shipments above or open any row directly.",
    };
  }

  if (isHealthPlotMetric(series.metric)) {
    const hkType = HEALTH_METRIC_TO_HK_TYPE[series.metric];
    const isSleep =
      series.metric === "health.sleep_duration" ||
      series.metric === "health.sleep_stages";
    const sleepWindow: SleepEvidenceWindow | null =
      isSleep || series.metric === "health.sleeping_hr"
        ? {
            dateFrom: range.start,
            dateTo: range.end,
            start: householdDateTime(
              shiftPlainDate(range.start, -1),
              18 * 60,
            ).toISOString(),
            end: householdDateTime(range.end, 18 * 60).toISOString(),
          }
        : null;
    const from =
      sleepWindow?.start ?? householdDateTime(range.start).toISOString();
    const stage =
      series.metric === "health.sleep_stages" ? series.breakdownKey : null;
    const overlapLabels =
      series.metric === "health.sleep_duration" ||
      series.metric === "health.sleep_stages"
        ? requiredSleepEvidenceStages(series.metric, stage)
        : undefined;
    const before = sleepWindow
      ? sleepWindow.end
      : householdDateTime(shiftPlainDate(range.end, 1)).toISOString();
    return {
      kind: "health_readings",
      metric: series.metric,
      input: {
        ...(requestFilters?.member ? { member: requestFilters.member } : {}),
        type: hkType,
        from,
        before,
        ...(isSleep ? { overlapLabels } : {}),
        limit: isSleep ? SLEEP_EVIDENCE_FETCH_LIMIT : EVIDENCE_PAGE_SIZE,
      },
      typeLabel: HEALTH_HK_TYPE_LABELS[hkType] ?? hkType,
      sleepStageKey:
        series.metric === "health.sleep_stages" ? series.breakdownKey : null,
      sleepWindow,
      effectiveRange: range,
      timeBasis,
    };
  }

  if (isCoachingPlotMetric(series.metric)) {
    const requestedDays = plainDateDaysBetween(range.start, range.end) + 1;
    const rangeDays = Math.max(
      7,
      Math.min(MAX_COACHING_EVIDENCE_DAYS, requestedDays),
    );
    return {
      kind: "coaching_days",
      metric: series.metric,
      input: {
        ...(requestFilters?.member ? { memberId: requestFilters.member } : {}),
        asOfDate: range.end,
        rangeDays,
      },
      effectiveRange: range,
      timeBasis,
    };
  }

  if (series.drill) {
    return {
      kind: "entity_drill",
      drill: series.drill,
      effectiveRange: range,
      timeBasis,
    };
  }

  return {
    kind: "unavailable",
    timeBasis,
    reason: describeUnavailableDrillReason(series),
  };
}

const DIMENSION_CHIP_LABELS: Record<string, string> = {
  spendingCategory: "Category",
  vendor: "Vendor",
  project: "Project",
  costType: "Cost type",
  trade: "Trade",
  carrier: "Carrier",
  shipmentStatus: "Status",
};

/** Build human-readable active scope chips for expense and shipment evidence views. */
export function describeActiveScopeChips(
  series: PlotSeriesOut,
  plan: PlotEvidencePlan,
): EvidenceScopeChip[] {
  const chips: EvidenceScopeChip[] = [];

  if (plan.kind === "expense_rows") {
    const f = plan.scopeFilters;
    if (f?.spendingCategoryParent) {
      chips.push({
        key: "filter:spendingCategoryParent",
        label: "Parent category",
        value: f.spendingCategoryParent,
        entityRef: {
          entity: "spendingCategory",
          id: f.spendingCategoryParent,
        },
      });
    } else if (f?.spendingCategory) {
      chips.push({
        key: "filter:spendingCategory",
        label: "Category",
        value: f.spendingCategory,
        entityRef: { entity: "spendingCategory", id: f.spendingCategory },
      });
    }
    if (f?.vendor) {
      chips.push({
        key: "filter:vendor",
        label: "Vendor",
        value: f.vendor,
        entityRef: { entity: "vendor", id: f.vendor },
      });
    }
    if (f?.project) {
      chips.push({
        key: "filter:project",
        label: "Project",
        value: f.project,
        entityRef: { entity: "project", id: f.project },
      });
    }
    if (f?.costType) {
      chips.push({
        key: "filter:costType",
        label: "Cost type",
        value: f.costType
          .split(",")
          .map((part) => humanize(part.trim()))
          .join(", "),
      });
    }
    if (f?.lineKind) {
      chips.push({
        key: "filter:lineKind",
        label: "Line kind",
        value: f.lineKind
          .split(",")
          .map((part) => humanize(part.trim()))
          .join(", "),
      });
    }
    if (f?.includeFuture) {
      chips.push({
        key: "filter:includeFuture",
        label: "Future",
        value: "Included",
      });
    }

    for (const seg of series.path ?? []) {
      const label =
        DIMENSION_CHIP_LABELS[seg.dimension] ?? humanize(seg.dimension);
      if (seg.key === OTHER_BUCKET) {
        const planSeg = plan.input.path?.find(
          (p) => p.dimension === seg.dimension && p.key === OTHER_BUCKET,
        );
        const count = planSeg?.excludedKeys?.length ?? 0;
        chips.push({
          key: `path:${seg.dimension}:${seg.key}`,
          label,
          value:
            count > 0
              ? `Other (excludes ${count} ${count === 1 ? "group" : "groups"})`
              : "Other",
        });
      } else {
        const chip: EvidenceScopeChip = {
          key: `path:${seg.dimension}:${seg.key}`,
          label,
          value: seg.label,
        };
        const entity = seg.dimension;
        if (
          entity === "spendingCategory" ||
          entity === "vendor" ||
          entity === "project"
        ) {
          // Group keys can also be synthetic labels such as "unclassified".
          const id = shortcodeSchema(entity).safeParse(seg.key);
          if (id.success) chip.entityRef = { entity, id: id.data };
        }
        chips.push(chip);
      }
    }
  } else if (plan.kind === "shipment_rows") {
    const carrier = plan.input.carrier;
    if (plan.isOther) {
      chips.push({
        key: "carrier:other",
        label: "Carrier",
        value: `Other (excludes ${plan.excludedCarrierCount} ${plan.excludedCarrierCount === 1 ? "carrier" : "carriers"})`,
      });
    } else if (carrier === UNKNOWN_CARRIER_KEY) {
      chips.push({
        key: "carrier:unknown",
        label: "Carrier",
        value: plan.carrierLabel,
      });
    } else if (carrier) {
      chips.push({
        key: `carrier:${carrier}`,
        label: "Carrier",
        value: plan.carrierLabel,
        entityRef: { entity: "vendor", id: carrier },
      });
    } else {
      chips.push({
        key: "carrier:all",
        label: "Carrier",
        value: "All carriers",
      });
    }
  } else if (plan.kind === "health_readings") {
    chips.push(
      {
        key: "health:member",
        label: "Member",
        value: plan.input.member ?? "Default member",
        ...(plan.input.member
          ? {
              entityRef: {
                entity: "ledgerParty" as const,
                id: plan.input.member,
              },
            }
          : {}),
      },
      {
        key: `health:type:${plan.input.type}`,
        label: "Stream",
        value: plan.typeLabel,
      },
    );
    if (plan.sleepStageKey) {
      chips.push({
        key: `health:stage:${plan.sleepStageKey}`,
        label: "Stage",
        value: series.breakdownLabel ?? humanize(plan.sleepStageKey),
      });
    } else if (plan.metric === "health.sleep_duration") {
      chips.push({
        key: "health:stage:asleep",
        label: "Stages",
        value: "Asleep (excl. awake)",
      });
    }
  } else if (plan.kind === "coaching_days") {
    chips.push({
      key: "coaching:member",
      label: "Member",
      value: plan.input.memberId ?? "Default member",
      ...(plan.input.memberId
        ? {
            entityRef: {
              entity: "ledgerParty" as const,
              id: plan.input.memberId,
            },
          }
        : {}),
    });
  }

  return chips;
}

/**
 * Resolve, clip, and conflict-reconcile raw HealthKit sleep samples using the
 * exact same canonical wake-date sweep-line as `aggregateSleepByWakeDate`:
 * - Excludes non-sleep labels (`inBed`, null, unknown) and zero/negative intervals.
 * - Clips intervals crossing any local 18:00 wake-date boundary (including 23h/25h DST nights).
 * - Resolves overlapping stages by priority (`REM > Deep > Core > Unspecified > Awake`)
 *   and unions overlapping same-stage intervals across duplicate devices.
 * - Omits wake dates with no asleep intervals (matching `aggregateSleepByWakeDate`).
 * - For `health.sleep_duration`, returns all winning asleep segments (excluding `awake`).
 * - For `health.sleep_stages`, scopes to `sleepStageKey` when present.
 */
export function clipSleepEvidenceSamples<T extends RawHealthReadingSample>(
  samples: readonly T[],
  options: {
    window: SleepEvidenceWindow;
    metric: "health.sleep_duration" | "health.sleep_stages";
    sleepStageKey: string | null;
  },
): ClippedSleepEvidenceRow<T>[] {
  const targetStage =
    options.metric === "health.sleep_stages" && options.sleepStageKey !== null
      ? normalizeSleepStage(options.sleepStageKey)
      : null;
  if (
    options.metric === "health.sleep_stages" &&
    options.sleepStageKey !== null &&
    !targetStage
  ) {
    return [];
  }

  // Deduplicate identical sample UUIDs across paginated reads.
  const seenUuids = new Set<string>();
  const deduped: T[] = [];
  for (const sample of samples) {
    if (sample.uuid) {
      if (seenUuids.has(sample.uuid)) continue;
      seenUuids.add(sample.uuid);
    }
    deduped.push(sample);
  }

  const resolvedNights = resolveSleepByWakeDate(deduped, {
    dateFrom: options.window.dateFrom,
    dateTo: options.window.dateTo,
  });

  interface CoalescedGroup {
    wakeDate: string;
    nightStartMs: number;
    nightEndMs: number;
    startMs: number;
    endMs: number;
    stage: SleepStageKey;
    samples: T[];
  }

  const groups: CoalescedGroup[] = [];
  for (const night of resolvedNights.values()) {
    for (const seg of night.segments) {
      if (options.metric === "health.sleep_duration") {
        if (!ASLEEP_STAGE_SET.has(seg.stage)) continue;
      } else if (targetStage && seg.stage !== targetStage) {
        continue;
      }

      const prev = groups.at(-1);
      const sharesSample =
        prev !== undefined &&
        prev.wakeDate === seg.wakeDate &&
        prev.stage === seg.stage &&
        prev.endMs === seg.startMs &&
        seg.samples.some((candidate) => prev.samples.includes(candidate));

      if (sharesSample) {
        prev.endMs = seg.endMs;
        for (const candidate of seg.samples) {
          if (!prev.samples.includes(candidate)) {
            prev.samples.push(candidate);
          }
        }
      } else {
        groups.push({
          wakeDate: seg.wakeDate,
          nightStartMs: seg.nightStartMs,
          nightEndMs: seg.nightEndMs,
          startMs: seg.startMs,
          endMs: seg.endMs,
          stage: seg.stage,
          samples: [...seg.samples],
        });
      }
    }
  }

  return groups.map((group) => {
    const primary = group.samples[0]!;
    const rawBounds = group.samples.map((s) => ({
      startMs: Date.parse(s.start),
      endMs: Date.parse(s.end),
    }));
    const minRawStartMs = Math.min(...rawBounds.map((b) => b.startMs));
    const maxRawEndMs = Math.max(...rawBounds.map((b) => b.endMs));
    const clippedAtStart =
      group.startMs === group.nightStartMs &&
      rawBounds.some((b) => b.startMs < group.nightStartMs);
    const clippedAtEnd =
      group.endMs === group.nightEndMs &&
      rawBounds.some((b) => b.endMs > group.nightEndMs);
    const isOverlapTrimmed = rawBounds.some((b) => {
      const nightClippedStart = Math.max(b.startMs, group.nightStartMs);
      const nightClippedEnd = Math.min(b.endMs, group.nightEndMs);
      return nightClippedStart < group.startMs || nightClippedEnd > group.endMs;
    });
    const isMergedOverlap = group.samples.length > 1;
    const sources: string[] = [];
    for (const s of group.samples) {
      const label = s.source.trim();
      if (label && !sources.includes(label)) {
        sources.push(label);
      }
    }
    const clippedStart = new Date(group.startMs).toISOString();
    const clippedEnd = new Date(group.endMs).toISOString();

    return {
      key: `${group.wakeDate}:${group.stage}:${clippedStart}:${clippedEnd}`,
      wakeDate: group.wakeDate,
      sample: primary,
      samples: group.samples,
      sources,
      stage: group.stage,
      clippedStart,
      clippedEnd,
      clippedDurationMs: group.endMs - group.startMs,
      rawDurationMs: maxRawEndMs - minRawStartMs,
      clippedAtStart,
      clippedAtEnd,
      isClipped: clippedAtStart || clippedAtEnd,
      isOverlapTrimmed,
      isMergedOverlap,
    };
  });
}
