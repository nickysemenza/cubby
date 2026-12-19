import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import {
  vendorShortcode,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import {
  plotShipmentRowsInputSchema,
  type PlotGranularity,
  type PlotMetricId,
  type PlotQueryOutput,
  type PlotSeriesOut,
  type PlotShipmentRowsInput,
  type PlotShipmentRowsOutput,
  type PlotUnit,
} from "@cubby/schemas/plot";

import {
  serializeExploreState,
  type ExploreDeskState,
  type ExplorePanelState,
  type ExploreReportFilter,
} from "~/domains/plot/ui/explore-link";
import { EXPLORE_URL_VERSION } from "~/domains/plot/ui/explore-search";
import type { BreakdownDisplayMode } from "~/domains/plot/ui/plot-canvas";
import {
  formatHumanDateRange,
  formatPlotDelta,
  formatPlotValue,
} from "~/domains/plot/ui/plot-format";
import { splitRollupSeries } from "~/domains/plot/ui/plot-layout";
import { formatCount, formatPercent } from "~/lib/number-format";

import {
  compactShipmentsInsightsSearch,
  normalizeValidatedExcludeCarriers,
  type ShipmentsInsightsSearch,
} from "./shipments-insights-search";

export type ShipmentTimingViewId = PlotShipmentRowsInput["basis"];
export type ShipmentTimingInclusion = PlotShipmentRowsInput["inclusion"];
export type ShipmentTimingSortBy = PlotShipmentRowsInput["sortBy"];
export type ShipmentTimingSortDir = PlotShipmentRowsInput["sortDir"];
export type ShipmentTimingExclusionReason = NonNullable<
  PlotShipmentRowsInput["exclusionReason"]
>;

export const UNKNOWN_CARRIER_KEY = "__unknown_carrier__";
export const OTHER_CARRIER_KEY = "__other__";
export const OTHER_ACTIVITY_CARRIER_KEY = "__other__:activity";
export const OTHER_DELIVERY_CARRIER_KEY = "__other__:delivery";

/** True when a carrier key represents an unassigned/missing carrier in either volume (`__none__`) or timing (`__unknown_carrier__`). */
export function isUnknownCarrierKey(key: string | null | undefined): boolean {
  return key === UNKNOWN_CARRIER_KEY || key === FILTER_NONE;
}

/** True when a carrier key represents an Other bucket (combined or cohort-scoped). */
export function isOtherCarrierKey(key: string | null | undefined): boolean {
  return (
    key === OTHER_CARRIER_KEY ||
    key === OTHER_ACTIVITY_CARRIER_KEY ||
    key === OTHER_DELIVERY_CARRIER_KEY
  );
}

/**
 * Normalize carrier breakdown keys across activity volume (`FILTER_NONE` = `__none__`)
 * and delivery timing (`__unknown_carrier__`) so unresolved carriers never split into
 * two rows.
 */
export function normalizeCarrierKey(
  key: string,
  role?: PlotSeriesOut["role"],
): string {
  if (role === "unresolved" || isUnknownCarrierKey(key)) {
    return UNKNOWN_CARRIER_KEY;
  }
  if (role === "other" || key === OTHER_CARRIER_KEY) {
    return OTHER_CARRIER_KEY;
  }
  return key;
}

/** True when a carrier key is a concrete vendor shortcode usable in `plot.query` filters. */
export function isNamedCarrierKey(
  key: string | null | undefined,
): key is VendorShortcode {
  return vendorShortcode.safeParse(key).success;
}

export interface ShipmentTimingViewSpec {
  id: ShipmentTimingViewId;
  label: string;
  shortLabel: string;
  p50Metric: PlotMetricId;
  p90Metric: PlotMetricId;
  unit: Extract<PlotUnit, "days" | "hours">;
  dateBasisLabel: string;
  startLabel: string;
  endLabel: string;
  scanColumnLabel: string;
  formulaSummary: string;
  caveat: string;
  emptyMessage: string;
  emptyDescription: string;
}

export const SHIPMENT_TIMING_VIEWS: Record<
  ShipmentTimingViewId,
  ShipmentTimingViewSpec
> = {
  order: {
    id: "order",
    label: "Order to package delivery",
    shortLabel: "Order → delivery",
    p50Metric: "shipment.order_to_delivery_p50_days",
    p90Metric: "shipment.order_to_delivery_p90_days",
    unit: "days",
    dateBasisLabel: "Delivery date (household calendar)",
    startLabel: "Linked purchase date",
    endLabel: "Confirmed package delivery day",
    scanColumnLabel: "Order date",
    formulaSummary:
      "Whole calendar days from linked Purchase.date to confirmed delivery day per incoming package. Same-day arrival is 0 days.",
    caveat:
      "Counts each incoming package once. Split orders contribute one observation per package; complete-order timing is not inferred unless all packages are verified.",
    emptyMessage: "No order-to-delivery timings in this window",
    emptyDescription:
      "Requires incoming packages with a linked purchase date and a confirmed (non-estimate, non-notification) delivery date.",
  },
  notice: {
    id: "notice",
    label: "Shipping notice to delivery",
    shortLabel: "Notice → delivery",
    p50Metric: "shipment.notice_to_delivery_p50_days",
    p90Metric: "shipment.notice_to_delivery_p90_days",
    unit: "days",
    dateBasisLabel: "Delivery date (household calendar)",
    startLabel: "First qualifying dispatch notice",
    endLabel: "Confirmed package delivery day",
    scanColumnLabel: "Dispatch notice",
    formulaSummary:
      "Whole calendar days from the first qualifying dispatch notice (vendor shipped or carrier acceptance) to confirmed delivery. Label creation alone does not establish dispatch.",
    caveat:
      "Notification receipt dates are labeled separately from stated merchant or carrier event times.",
    emptyMessage: "No shipping-notice timings in this window",
    emptyDescription:
      "Requires incoming packages with a qualifying dispatch notice (not label-only) and a confirmed delivery date.",
  },
  carrier: {
    id: "carrier",
    label: "Verified carrier transit",
    shortLabel: "Carrier scan → delivery",
    p50Metric: "shipment.transit_p50_hours",
    p90Metric: "shipment.transit_p90_hours",
    unit: "hours",
    dateBasisLabel: "Delivery date (household calendar)",
    startLabel: "Carrier acceptance timestamp",
    endLabel: "Verified delivery timestamp",
    scanColumnLabel: "Carrier scan",
    formulaSummary:
      "Exact hours between verified carrier possession and delivery timestamps (UTC instants, DST-safe). Compatible coarse siblings defer to exact timestamps only after conflict checks.",
    caveat:
      "Date-only observations and local clocks without an offset are excluded; never filled from purchase or notice dates.",
    emptyMessage: "No verified carrier transit times in this window",
    emptyDescription:
      "Requires both an exact carrier acceptance timestamp and an exact delivery timestamp without conflicting scans.",
  },
};

export const SHIPMENT_TIMING_VIEW_ORDER: readonly ShipmentTimingViewId[] = [
  "order",
  "notice",
  "carrier",
];

const EXCLUSION_LABELS: Record<string, string> = {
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
  negative_duration: "Reversed dates (late notice or negative elapsed)",
};

export function formatExclusionReason(reason: string): string {
  return EXCLUSION_LABELS[reason] ?? reason.replaceAll("_", " ");
}

export interface TimingSummaryStats {
  p50: number | null;
  p90: number | null;
  sampleCount: number;
  cohortCount: number;
  coverageShare: number | null;
  exclusions: readonly { reason: string; count: number }[];
  perBucketSamples: readonly number[];
  perBucketCohort: readonly number[];
}

export interface CarrierTimingStats {
  key: string;
  label: string;
  role: PlotSeriesOut["role"];
  p50: number | null;
  p90: number | null;
  sampleCount: number;
  cohortCount: number;
  coverageShare: number | null;
  exclusions: readonly { reason: string; count: number }[];
}

function sumArray(values: readonly number[] | undefined): number {
  if (!values) return 0;
  let total = 0;
  for (const n of values) total += n;
  return total;
}

function resolveCohortCount(
  sampleCount: number,
  eligibleCounts: readonly number[] | undefined,
  exclusions: readonly { reason: string; count: number }[] | undefined,
): { cohortCount: number; coverageShare: number | null } {
  if (eligibleCounts !== undefined) {
    const cohortCount = Math.max(sampleCount, sumArray(eligibleCounts));
    return {
      cohortCount,
      coverageShare: cohortCount > 0 ? sampleCount / cohortCount : null,
    };
  }
  if (exclusions !== undefined) {
    const excludedTotal = exclusions.reduce((sum, item) => sum + item.count, 0);
    const cohortCount = sampleCount + excludedTotal;
    return {
      cohortCount,
      coverageShare: cohortCount > 0 ? sampleCount / cohortCount : null,
    };
  }
  return { cohortCount: sampleCount, coverageShare: null };
}

/**
 * Guard against rendering stale placeholder data from a different timing view
 * (e.g. `order` series still in flight while switching to `notice` or `carrier`).
 */
export function hasTimingSpecData(
  data: PlotQueryOutput | undefined,
  spec: ShipmentTimingViewSpec,
): data is PlotQueryOutput {
  if (!data) return false;
  if (data.series.length === 0) return true;
  return data.series.some(
    (s) => s.metric === spec.p50Metric || s.metric === spec.p90Metric,
  );
}

export function extractTimingSummary(
  data: PlotQueryOutput | undefined,
  spec: ShipmentTimingViewSpec,
): {
  overall: TimingSummaryStats;
  byCarrier: Map<string, CarrierTimingStats>;
} {
  const safeSeries = hasTimingSpecData(data, spec) ? data.series : [];
  const { plotted, rollups } = splitRollupSeries(safeSeries);
  const rollupP50 =
    rollups.find((s) => s.metric === spec.p50Metric) ??
    plotted.find((s) => s.metric === spec.p50Metric && s.breakdownKey === null);
  const rollupP90 =
    rollups.find((s) => s.metric === spec.p90Metric) ??
    plotted.find((s) => s.metric === spec.p90Metric && s.breakdownKey === null);

  const sampleCount = rollupP50?.meta?.sampleCount ?? rollupP50?.count ?? 0;
  const overallCohort = resolveCohortCount(
    sampleCount,
    rollupP50?.meta?.eligibleCounts,
    rollupP50?.meta?.exclusions,
  );
  const overall: TimingSummaryStats = {
    p50: rollupP50?.total ?? null,
    p90: rollupP90?.total ?? null,
    sampleCount,
    cohortCount: overallCohort.cohortCount,
    coverageShare: overallCohort.coverageShare,
    exclusions: rollupP50?.meta?.exclusions ?? [],
    perBucketSamples: rollupP50?.meta?.sampleCounts ?? [],
    perBucketCohort: rollupP50?.meta?.eligibleCounts ?? [],
  };

  const p90ByKey = new Map<string, PlotSeriesOut>();
  for (const s of plotted) {
    if (s.metric === spec.p90Metric && s.breakdownKey !== null) {
      p90ByKey.set(normalizeCarrierKey(s.breakdownKey, s.role), s);
    }
  }

  const byCarrier = new Map<string, CarrierTimingStats>();
  for (const s of plotted) {
    if (s.metric !== spec.p50Metric || s.breakdownKey === null) continue;
    const normalizedKey = normalizeCarrierKey(s.breakdownKey, s.role);
    const p90Series = p90ByKey.get(normalizedKey);
    const sCount = s.meta?.sampleCount ?? s.count ?? 0;
    const carrierCohort = resolveCohortCount(
      sCount,
      s.meta?.eligibleCounts,
      s.meta?.exclusions,
    );
    byCarrier.set(normalizedKey, {
      key: normalizedKey,
      label:
        normalizedKey === UNKNOWN_CARRIER_KEY ? "Unknown carrier" : s.label,
      role: normalizedKey === UNKNOWN_CARRIER_KEY ? "unresolved" : s.role,
      p50: s.total,
      p90: p90Series?.total ?? null,
      sampleCount: sCount,
      cohortCount: carrierCohort.cohortCount,
      coverageShare: carrierCohort.coverageShare,
      exclusions: s.meta?.exclusions ?? [],
    });
  }

  return { overall, byCarrier };
}

export interface RankedCarrierRow {
  key: string;
  label: string;
  role: PlotSeriesOut["role"];
  color: string;
  /** Null when activity volume is unavailable (not loaded or folded into activity Other). */
  volumeCount: number | null;
  volumeShare: number | null;
  volumeCompareCount: number | null;
  volumeDeltaText: string | null;
  volumeDeltaPctText: string | null;
  volumeDeltaDirection: "up" | "down" | "flat" | null;
  p50: number | null;
  p90: number | null;
  timingSampleCount: number;
  timingCohortCount: number;
  timingCoverageShare: number | null;
  /** False when delivery timing was folded into timing Other and this carrier was not retained individually. */
  timingAvailable: boolean;
  /** Scope tag when an Other row only applies to one cohort (never combines incompatible Other sets). */
  cohortScope: "both" | "activity" | "delivery";
  /** Underlying volume series for inspection / drill when clicked. */
  volumeSeries: PlotSeriesOut | null;
}

function stringSetsEqual(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function createRankedCarrierRow(params: {
  key: string;
  vol: PlotSeriesOut | null;
  timing: CarrierTimingStats | null;
  role: PlotSeriesOut["role"];
  label: string;
  volumeUnavailable: boolean;
  timingUnavailable: boolean;
  cohortScope: "both" | "activity" | "delivery";
  totalShipments: number;
  resolveColor: (series: PlotSeriesOut) => string;
  fallbackColor: string;
}): RankedCarrierRow {
  const volumeCount = params.volumeUnavailable
    ? null
    : (params.vol?.total ?? 0);
  const volumeCompareCount = params.volumeUnavailable
    ? null
    : (params.vol?.compareTotal ?? null);
  const delta =
    volumeCount !== null && volumeCompareCount !== null
      ? formatPlotDelta(volumeCount, volumeCompareCount, "count")
      : null;

  return {
    key: params.key,
    label: params.label,
    role: params.role,
    color: params.vol ? params.resolveColor(params.vol) : params.fallbackColor,
    volumeCount,
    volumeShare:
      volumeCount !== null
        ? params.totalShipments > 0
          ? volumeCount / params.totalShipments
          : 0
        : null,
    volumeCompareCount,
    volumeDeltaText: delta?.text ?? null,
    volumeDeltaPctText: delta?.pctText ?? null,
    volumeDeltaDirection: delta?.direction ?? null,
    p50: params.timingUnavailable ? null : (params.timing?.p50 ?? null),
    p90: params.timingUnavailable ? null : (params.timing?.p90 ?? null),
    timingSampleCount: params.timingUnavailable
      ? 0
      : (params.timing?.sampleCount ?? 0),
    timingCohortCount: params.timingUnavailable
      ? 0
      : (params.timing?.cohortCount ?? 0),
    timingCoverageShare: params.timingUnavailable
      ? null
      : (params.timing?.coverageShare ?? null),
    timingAvailable: !params.timingUnavailable,
    cohortScope: params.cohortScope,
    volumeSeries: params.vol,
  };
}

function indexCarrierCohorts(
  plottedVolume: readonly PlotSeriesOut[],
  timingByCarrier: ReadonlyMap<string, CarrierTimingStats>,
) {
  const volumeByKey = new Map<string, PlotSeriesOut>();
  const volumeNamedKeys = new Set<string>();
  for (const s of plottedVolume) {
    if (s.breakdownKey === null) continue;
    const normalizedKey = normalizeCarrierKey(s.breakdownKey, s.role);
    volumeByKey.set(normalizedKey, s);
    if (
      s.role === "named" &&
      normalizedKey !== UNKNOWN_CARRIER_KEY &&
      normalizedKey !== OTHER_CARRIER_KEY
    ) {
      volumeNamedKeys.add(normalizedKey);
    }
  }

  const timingByKey = new Map<string, CarrierTimingStats>();
  const timingNamedKeys = new Set<string>();
  for (const [rawKey, stats] of timingByCarrier.entries()) {
    const normalizedKey = normalizeCarrierKey(rawKey, stats.role);
    timingByKey.set(normalizedKey, {
      ...stats,
      key: normalizedKey,
      role: normalizedKey === UNKNOWN_CARRIER_KEY ? "unresolved" : stats.role,
      label:
        normalizedKey === UNKNOWN_CARRIER_KEY ? "Unknown carrier" : stats.label,
    });
    if (
      stats.role === "named" &&
      normalizedKey !== UNKNOWN_CARRIER_KEY &&
      normalizedKey !== OTHER_CARRIER_KEY
    ) {
      timingNamedKeys.add(normalizedKey);
    }
  }

  return { volumeByKey, volumeNamedKeys, timingByKey, timingNamedKeys };
}

function buildOtherCarrierRows(params: {
  volumeByKey: ReadonlyMap<string, PlotSeriesOut>;
  timingByKey: ReadonlyMap<string, CarrierTimingStats>;
  otherMembershipsMatch: boolean;
  hasVolumeData: boolean;
  sharedRowCtx: {
    totalShipments: number;
    resolveColor: (series: PlotSeriesOut) => string;
    fallbackColor: string;
  };
}): RankedCarrierRow[] {
  const {
    volumeByKey,
    timingByKey,
    otherMembershipsMatch,
    hasVolumeData,
    sharedRowCtx,
  } = params;
  const volOther = volumeByKey.get(OTHER_CARRIER_KEY) ?? null;
  const timingOther = timingByKey.get(OTHER_CARRIER_KEY) ?? null;

  if (otherMembershipsMatch) {
    return [
      createRankedCarrierRow({
        ...sharedRowCtx,
        key: OTHER_CARRIER_KEY,
        vol: volOther,
        timing: timingOther,
        role: "other",
        label: volOther?.label ?? timingOther?.label ?? "Other",
        volumeUnavailable: !hasVolumeData,
        timingUnavailable: false,
        cohortScope: "both",
      }),
    ];
  }

  const out: RankedCarrierRow[] = [];
  if (volOther) {
    out.push(
      createRankedCarrierRow({
        ...sharedRowCtx,
        key: OTHER_ACTIVITY_CARRIER_KEY,
        vol: volOther,
        timing: null,
        role: "other",
        label: `${volOther.label} · activity`,
        volumeUnavailable: false,
        timingUnavailable: true,
        cohortScope: "activity",
      }),
    );
  }
  if (timingOther) {
    out.push(
      createRankedCarrierRow({
        ...sharedRowCtx,
        key: OTHER_DELIVERY_CARRIER_KEY,
        vol: null,
        timing: timingOther,
        role: "other",
        label: `${timingOther.label} · delivery`,
        volumeUnavailable: true,
        timingUnavailable: false,
        cohortScope: "delivery",
      }),
    );
  }
  return out;
}

/**
 * Merge carrier volume/share/change (`shipment.count`, activity date) with
 * sample-backed timing (`order`, `notice`, or `carrier`, delivery date) into
 * one ranked table:
 * - Normalizes `__none__` and `__unknown_carrier__` into one `Unknown carrier` row.
 * - Keeps unavailable volume distinct from zero when volume is folded into `Other`
 *   or not loaded, and unavailable timing distinct from "No sample" when timing is
 *   folded into `Other`.
 * - Never combines `Other` rows from activity volume and delivery timing unless
 *   both cohorts retained the exact same set of named carriers.
 */
export function buildRankedCarrierRows(input: {
  volumeData: PlotQueryOutput | undefined;
  timingByCarrier: ReadonlyMap<string, CarrierTimingStats>;
  resolveColor: (series: PlotSeriesOut) => string;
  fallbackColor: string;
}): {
  rows: RankedCarrierRow[];
  totalShipments: number;
  topNamedCarrier: RankedCarrierRow | null;
  unknownCarrier: RankedCarrierRow | null;
  hasIncompatibleOther: boolean;
} {
  const hasVolumeData = input.volumeData !== undefined;
  const { plotted, rollups } = splitRollupSeries(
    input.volumeData?.series ?? [],
  );
  const totalShipments =
    rollups[0]?.total ?? plotted.reduce((sum, s) => sum + (s.total ?? 0), 0);

  const { volumeByKey, volumeNamedKeys, timingByKey, timingNamedKeys } =
    indexCarrierCohorts(plotted, input.timingByCarrier);

  const volumeHasOther = volumeByKey.has(OTHER_CARRIER_KEY);
  const timingHasOther = timingByKey.has(OTHER_CARRIER_KEY);
  const otherMembershipsMatch =
    volumeHasOther &&
    timingHasOther &&
    stringSetsEqual(volumeNamedKeys, timingNamedKeys);
  const hasIncompatibleOther =
    (volumeHasOther || timingHasOther) && !otherMembershipsMatch;

  const nonOtherKeys = new Set<string>([
    ...volumeByKey.keys(),
    ...timingByKey.keys(),
  ]);
  nonOtherKeys.delete(OTHER_CARRIER_KEY);

  const sharedRowCtx = {
    totalShipments,
    resolveColor: input.resolveColor,
    fallbackColor: input.fallbackColor,
  };

  const rows: RankedCarrierRow[] = [];
  for (const key of nonOtherKeys) {
    const vol = volumeByKey.get(key) ?? null;
    const timing = timingByKey.get(key) ?? null;
    const isUnknown = key === UNKNOWN_CARRIER_KEY;
    const role: PlotSeriesOut["role"] = isUnknown
      ? "unresolved"
      : (vol?.role ?? timing?.role ?? "named");
    const label = isUnknown
      ? "Unknown carrier"
      : (vol?.label ?? timing?.label ?? key);
    const volumeUnavailable =
      !hasVolumeData || (role === "named" && vol === null && volumeHasOther);
    const timingUnavailable =
      role === "named" && timing === null && timingHasOther;

    rows.push(
      createRankedCarrierRow({
        ...sharedRowCtx,
        key,
        vol,
        timing,
        role,
        label,
        volumeUnavailable,
        timingUnavailable,
        cohortScope: "both",
      }),
    );
  }

  rows.push(
    ...buildOtherCarrierRows({
      volumeByKey,
      timingByKey,
      otherMembershipsMatch,
      hasVolumeData,
      sharedRowCtx,
    }),
  );

  const roleOrder = (role: PlotSeriesOut["role"]) =>
    role === "named" ? 0 : role === "other" ? 1 : 2;

  rows.sort(
    (a, b) =>
      roleOrder(a.role) - roleOrder(b.role) ||
      (b.volumeCount ?? -1) - (a.volumeCount ?? -1) ||
      b.timingSampleCount - a.timingSampleCount ||
      b.timingCohortCount - a.timingCohortCount ||
      a.label.localeCompare(b.label),
  );

  return {
    rows,
    totalShipments,
    topNamedCarrier: rows.find((r) => r.role === "named") ?? null,
    unknownCarrier: rows.find((r) => r.role === "unresolved") ?? null,
    hasIncompatibleOther,
  };
}

/** Build the one-line Orchard report takeaway answering "How long did orders take to arrive?". */
export function buildShippingTakeaway(
  spec: ShipmentTimingViewSpec,
  summary: TimingSummaryStats,
): string {
  if (summary.sampleCount === 0 || summary.p50 === null) {
    if (summary.cohortCount > 0) {
      return `No qualifying ${spec.shortLabel.toLowerCase()} samples across ${formatCount(summary.cohortCount)} delivered incoming ${summary.cohortCount === 1 ? "package" : "packages"} in this window.`;
    }
    return `No delivered incoming packages in this window.`;
  }
  const p50Text = formatPlotValue(summary.p50, spec.unit);
  const p90Text =
    summary.p90 !== null ? formatPlotValue(summary.p90, spec.unit) : null;
  const coverageText =
    summary.coverageShare !== null
      ? ` (${formatPercent(summary.coverageShare, { maximumFractionDigits: 0 })} coverage)`
      : "";
  const sampleText = `${formatCount(summary.sampleCount)} of ${formatCount(summary.cohortCount)} delivered incoming ${summary.cohortCount === 1 ? "package" : "packages"}`;
  return p90Text
    ? `Typical package arrived in ${p50Text} (90th percentile ${p90Text}) across ${sampleText}${coverageText}.`
    : `Typical package arrived in ${p50Text} across ${sampleText}${coverageText}.`;
}

/** Extract compact 1–2 letter initials for carrier/merchant fallback badges. */
export function entityInitials(name: string): string {
  const words = name.trim().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
}

/** Accessible full text description for a carrier's timing range and coverage. */
export function describeCarrierTiming(
  row: Pick<
    RankedCarrierRow,
    "label" | "p50" | "p90" | "timingSampleCount" | "timingCohortCount"
  >,
  unit: Extract<PlotUnit, "days" | "hours">,
): string {
  if (row.p50 === null || row.timingSampleCount === 0) {
    return `${row.label}: no qualifying timing samples (${formatCount(row.timingCohortCount)} delivered)`;
  }
  const parts = [`${row.label}: median ${formatPlotValue(row.p50, unit)}`];
  if (row.p90 !== null) {
    parts.push(`90th percentile ${formatPlotValue(row.p90, unit)}`);
  }
  parts.push(
    `${formatCount(row.timingSampleCount)} of ${formatCount(row.timingCohortCount)} delivered packages`,
  );
  return parts.join(", ");
}

/** Build a single-request ungrouped PlotQueryOutput slice for the primary timing trend chart. */
export function sliceTimingTrendQuery(
  data: PlotQueryOutput | undefined,
  spec: ShipmentTimingViewSpec,
): PlotQueryOutput | undefined {
  if (!hasTimingSpecData(data, spec)) return undefined;
  const trendSeries = data.series.filter(
    (s) =>
      (s.metric === spec.p50Metric || s.metric === spec.p90Metric) &&
      s.breakdownKey === null &&
      s.role !== "rollup",
  );
  if (trendSeries.length > 0) {
    return { ...data, series: trendSeries };
  }
  // Fallback to rollups if only grouped series were requested
  const rollups = data.series
    .filter(
      (s) =>
        (s.metric === spec.p50Metric || s.metric === spec.p90Metric) &&
        s.role === "rollup",
    )
    .map((s) => ({
      ...s,
      role: "named" as const,
      breakdownKey: null,
      breakdownLabel: null,
    }));
  return { ...data, series: rollups };
}

/**
 * Named carrier shortcodes from the delivery timing cohort (`timingByCarrier`)
 * to exclude when drilling into delivery `Other` (`__other__`), without mixing
 * in activity-only carriers or silently truncating past the server cap.
 */
export function resolveOtherExcludeCarriers(
  timingByCarrier: ReadonlyMap<string, CarrierTimingStats>,
): string[] {
  const excluded: string[] = [];
  const seen = new Set<string>();
  for (const entry of timingByCarrier.values()) {
    if (entry.role !== "named" || !isNamedCarrierKey(entry.key)) continue;
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    excluded.push(entry.key);
  }
  return excluded;
}

/**
 * Named carrier shortcodes from an activity volume query (`shipment.count`),
 * used as the exact complement when highlighting or filtering `Other · activity`.
 */
export function resolveVolumeOtherExcludeCarriers(
  volumeData: PlotQueryOutput | undefined,
): string[] {
  if (!volumeData) return [];
  const { plotted } = splitRollupSeries(volumeData.series);
  const excluded: string[] = [];
  const seen = new Set<string>();
  for (const series of plotted) {
    if (series.role !== "named" || series.breakdownKey === null) continue;
    const key = normalizeCarrierKey(series.breakdownKey, series.role);
    if (!isNamedCarrierKey(key) || seen.has(key)) continue;
    seen.add(key);
    excluded.push(key);
  }
  return excluded;
}

export interface HighlightedOtherFilterResolution {
  canApply: boolean;
  highlightExcludeCarriers: string[];
  applyExcludeCarriers: string[];
}

/**
 * Resolve highlight matching and "Filter report" eligibility for a highlighted
 * `Other` row while keeping activity-cohort and delivery-cohort complements
 * distinct and honoring the server exclusion cap without silent truncation.
 */
export function resolveHighlightedOtherFilter(params: {
  highlightedCarrier: string | null;
  timingByCarrier: ReadonlyMap<string, CarrierTimingStats>;
  timingSettled: boolean;
  volumeExcludeCarriers: readonly string[];
  volumeSettled: boolean;
}): HighlightedOtherFilterResolution {
  if (!isOtherCarrierKey(params.highlightedCarrier)) {
    return {
      canApply: true,
      highlightExcludeCarriers: [],
      applyExcludeCarriers: [],
    };
  }

  if (params.highlightedCarrier === OTHER_ACTIVITY_CARRIER_KEY) {
    const validated = normalizeValidatedExcludeCarriers(
      params.volumeExcludeCarriers,
    );
    return {
      canApply: Boolean(params.volumeSettled && validated),
      highlightExcludeCarriers: [...params.volumeExcludeCarriers],
      applyExcludeCarriers: validated ?? [],
    };
  }

  const timingExcludeCarriers = resolveOtherExcludeCarriers(
    params.timingByCarrier,
  );
  const validated = normalizeValidatedExcludeCarriers(timingExcludeCarriers);
  const timingHasOther = params.timingByCarrier.has(OTHER_CARRIER_KEY);

  if (
    params.highlightedCarrier === OTHER_DELIVERY_CARRIER_KEY ||
    timingHasOther
  ) {
    return {
      canApply: Boolean(params.timingSettled && validated),
      highlightExcludeCarriers: timingExcludeCarriers,
      // Delivery-derived Other omits explicit URL exclusions so
      // resolveOtherComplementState derives fresh complements across
      // delivery-range changes while explicit activity/URL exclusions stay intact.
      applyExcludeCarriers: [],
    };
  }

  // Generic __other__ when delivery timing settled without an Other bucket:
  // omit explicit URL exclusions so resolveOtherComplementState resolves
  // cleanly to proven or expected_empty without freezing delivery siblings.
  return {
    canApply: params.timingSettled,
    highlightExcludeCarriers: timingExcludeCarriers,
    applyExcludeCarriers: [],
  };
}

export interface HighlightedBucket {
  key: string;
  label: string;
  start: string;
  end: string;
  dateBasis: ShipmentDateBasis;
}

/**
 * Merge transient carrier and/or date-bucket highlights into report search
 * state. Refuses partial date-only application when a highlighted `Other`
 * carrier cannot be applied, keeps delivery-derived `Other` dynamic
 * (`excludeCarriers: undefined`), and preserves explicit `Other` exclusions
 * (activity-cohort or restored URL) across delivery-only changes.
 */
export function mergeHighlightIntoSearch(params: {
  prev: ShipmentsInsightsSearch;
  highlightedCarrier: string | null;
  canApplyOtherCarrier: boolean;
  highlightedOtherExcludeCarriers: readonly string[];
  highlightedBucket: HighlightedBucket | null;
  deliveryBounds: { from: string; to: string };
  activityBounds: { from: string; to: string };
}): ShipmentsInsightsSearch {
  if (!params.highlightedCarrier && !params.highlightedBucket) {
    return params.prev;
  }
  if (
    isOtherCarrierKey(params.highlightedCarrier) &&
    !params.canApplyOtherCarrier
  ) {
    return params.prev;
  }

  let validatedActivityExcludes: string[] | undefined;
  if (params.highlightedCarrier === OTHER_ACTIVITY_CARRIER_KEY) {
    validatedActivityExcludes = normalizeValidatedExcludeCarriers(
      params.highlightedOtherExcludeCarriers,
    );
    if (!validatedActivityExcludes) {
      return params.prev;
    }
  }

  const next: ShipmentsInsightsSearch = { ...params.prev, page: 1 };
  if (params.highlightedCarrier) {
    if (isUnknownCarrierKey(params.highlightedCarrier)) {
      next.carrier = UNKNOWN_CARRIER_KEY;
      next.excludeCarriers = undefined;
    } else if (params.highlightedCarrier === OTHER_ACTIVITY_CARRIER_KEY) {
      next.carrier = OTHER_CARRIER_KEY;
      next.excludeCarriers = validatedActivityExcludes;
    } else if (isOtherCarrierKey(params.highlightedCarrier)) {
      next.carrier = OTHER_CARRIER_KEY;
      next.excludeCarriers = undefined;
    } else {
      next.carrier = params.highlightedCarrier;
      next.excludeCarriers = undefined;
    }
  }
  if (params.highlightedBucket?.dateBasis === "delivery") {
    const clamped = clampDateRangeToBounds(
      {
        start: params.highlightedBucket.start,
        end: params.highlightedBucket.end,
      },
      params.deliveryBounds,
    );
    if (clamped) {
      next.deliveryFrom = clamped.start;
      next.deliveryTo = clamped.end;
    }
  } else if (params.highlightedBucket?.dateBasis === "activity") {
    const clamped = clampDateRangeToBounds(
      {
        start: params.highlightedBucket.start,
        end: params.highlightedBucket.end,
      },
      params.activityBounds,
    );
    if (clamped) {
      next.activityFrom = clamped.start;
      next.activityTo = clamped.end;
    }
  }
  return next;
}

export type OtherComplementResolution =
  | { status: "not_applicable" }
  | { status: "pending" }
  | { status: "proven"; excludeCarriers: string[] }
  | { status: "expected_empty" }
  | { status: "error"; error: unknown };

/**
 * Determine whether an applied `Other` carrier filter has a proven named
 * exclusion complement for the current delivery cohort before issuing
 * `plot.shipmentRows` or offering a `shippingRows` handoff to Explore.
 */
export function resolveOtherComplementState(params: {
  appliedCarrier: string | null;
  excludeCarriers: readonly string[];
  explicitExcludeCarriers?: readonly string[];
  timingSettled: boolean;
  timingHasOther: boolean;
  timingError: unknown;
}): OtherComplementResolution {
  if (!isOtherCarrierKey(params.appliedCarrier)) {
    return { status: "not_applicable" };
  }

  if (params.explicitExcludeCarriers !== undefined) {
    const validated = normalizeValidatedExcludeCarriers(
      params.explicitExcludeCarriers,
    );
    if (validated) {
      return { status: "proven", excludeCarriers: validated };
    }
    return {
      status: "error",
      error: new Error(
        "Cannot prove Other carrier complement from invalid carrier exclusions.",
      ),
    };
  }

  if (params.timingError) {
    return { status: "error", error: params.timingError };
  }

  if (!params.timingSettled) {
    return { status: "pending" };
  }

  if (!params.excludeCarriers.every((key) => isNamedCarrierKey(key))) {
    return {
      status: "error",
      error: new Error(
        "Cannot prove Other carrier complement from invalid named sibling carriers.",
      ),
    };
  }

  const validated = normalizeValidatedExcludeCarriers(params.excludeCarriers);

  // When delivery timing itself folds into Other, use fresh timing siblings
  // within the server exclusion cap, failing closed otherwise.
  if (params.timingHasOther) {
    if (validated) {
      return { status: "proven", excludeCarriers: validated };
    }
    return {
      status: "error",
      error: new Error(
        "Cannot prove Other carrier complement from available named sibling carriers.",
      ),
    };
  }

  // Delivery timing settled cleanly with no Other bucket.
  // - 1..MAX_EXCLUDE_CARRIERS named delivery carriers: prove complement via server.
  // - 0 or >MAX_EXCLUDE_CARRIERS valid named delivery carriers: delivery Other
  //   is provably empty without truncating exclusions.
  if (validated) {
    return { status: "proven", excludeCarriers: validated };
  }

  return { status: "expected_empty" };
}

/** Deterministic empty `plot.shipmentRows` payload for a provably empty Other cohort. */
export function buildEmptyShipmentRowsOutput(params: {
  dateFrom: string;
  dateTo: string;
  basis: ShipmentTimingViewId;
  page: number;
  pageSize: number;
}): PlotShipmentRowsOutput {
  return {
    basis: params.basis,
    unit: params.basis === "carrier" ? "hours" : "days",
    dateFrom: params.dateFrom,
    dateTo: params.dateTo,
    totalCohort: 0,
    eligibleCount: 0,
    excludedCount: 0,
    undatedDeliveryCount: 0,
    legacyTimeBasisCount: 0,
    p50: null,
    p90: null,
    exclusions: [],
    filteredTotal: 0,
    page: Math.max(1, params.page),
    pageSize: params.pageSize,
    rows: [],
  };
}

/** Build the exact server input for `plot.shipmentRows`. */
export function buildShipmentRowsQueryInput(params: {
  dateFrom: string;
  dateTo: string;
  basis: ShipmentTimingViewId;
  carrier: string | null;
  excludeCarriers?: readonly string[];
  inclusion: ShipmentTimingInclusion;
  exclusionReason: ShipmentTimingExclusionReason | null;
  sortBy: ShipmentTimingSortBy;
  sortDir: ShipmentTimingSortDir;
  page: number;
  pageSize: number;
}): PlotShipmentRowsInput {
  const input: PlotShipmentRowsInput = {
    dateFrom: params.dateFrom,
    dateTo: params.dateTo,
    basis: params.basis,
    inclusion: params.exclusionReason ? "excluded" : params.inclusion,
    sortBy: params.sortBy,
    sortDir: params.sortDir,
    page: Math.max(1, params.page),
    pageSize: params.pageSize,
  };
  if (params.carrier) {
    const normalizedCarrier = isUnknownCarrierKey(params.carrier)
      ? UNKNOWN_CARRIER_KEY
      : isOtherCarrierKey(params.carrier)
        ? OTHER_CARRIER_KEY
        : params.carrier;
    input.carrier = normalizedCarrier;
    if (
      normalizedCarrier === OTHER_CARRIER_KEY &&
      params.excludeCarriers &&
      params.excludeCarriers.length > 0
    ) {
      input.excludeCarriers = [...params.excludeCarriers];
    }
  }
  if (params.exclusionReason) {
    input.exclusionReason = params.exclusionReason;
  }
  return input;
}

export type ShipmentDateBasis = "delivery" | "activity";

export interface ReportFilterCompatibility {
  compatiblePanels: string[];
  incompatiblePanels: string[];
  note: string | null;
}

/**
 * Preview which report panels can follow a highlighted carrier and/or date
 * bucket before the user clicks "Filter report". Never mixes activity-date and
 * delivery-date cohorts.
 */
export function describeReportFilterCompatibility(selection: {
  carrierKey: string | null;
  bucketDateBasis: ShipmentDateBasis | null;
}): ReportFilterCompatibility {
  const hasCarrier = Boolean(selection.carrierKey);
  const isNamedCarrier = isNamedCarrierKey(selection.carrierKey);
  const basis = selection.bucketDateBasis;

  if (basis === "delivery") {
    if (hasCarrier && !isNamedCarrier) {
      return {
        compatiblePanels: ["Contributing shipments"],
        incompatiblePanels: [
          "Timing trend",
          "Carrier breakdown",
          "Volume by carrier",
          "Shipments by status",
        ],
        note: "Only Contributing shipments can filter by Other/Unknown carrier; activity-date charts never inherit delivery-date filters.",
      };
    }
    return {
      compatiblePanels: ["Timing trend", "Contributing shipments"],
      incompatiblePanels: ["Volume by carrier", "Shipments by status"],
      note: "Activity-date panels stay unfiltered (delivery-date filter is never applied to activity dates).",
    };
  }

  if (basis === "activity") {
    if (hasCarrier && !isNamedCarrier) {
      return {
        compatiblePanels: ["Contributing shipments"],
        incompatiblePanels: [
          "Timing trend",
          "Carrier breakdown",
          "Volume by carrier",
          "Shipments by status",
        ],
        note: "Activity-date filter applies to Volume & Status; Other/Unknown carrier applies only to Contributing shipments.",
      };
    }
    return {
      compatiblePanels: ["Volume by carrier", "Shipments by status"],
      incompatiblePanels: ["Timing trend", "Contributing shipments"],
      note: "Delivery-date panels stay unfiltered (activity-date filter is never applied to delivery cohorts).",
    };
  }

  if (hasCarrier) {
    if (isNamedCarrier) {
      return {
        compatiblePanels: [
          "Timing trend",
          "Carrier breakdown",
          "Volume by carrier",
          "Shipments by status",
          "Contributing shipments",
        ],
        incompatiblePanels: [],
        note: null,
      };
    }
    return {
      compatiblePanels: ["Contributing shipments"],
      incompatiblePanels: [
        "Timing trend",
        "Carrier breakdown",
        "Volume by carrier",
        "Shipments by status",
      ],
      note: "Plot series filters require a named carrier; charts above stay unfiltered.",
    };
  }

  return { compatiblePanels: [], incompatiblePanels: [], note: null };
}

/**
 * Clamp a selected calendar bucket (`start..end`) to its originating query
 * bounds (`from..to`) so selecting a partial boundary bucket never expands a
 * filtered date range. Returns `null` when disjoint.
 */
export function clampDateRangeToBounds(
  range: { start: string; end: string },
  bounds: { from: string; to: string },
): { start: string; end: string } | null {
  const start = range.start < bounds.from ? bounds.from : range.start;
  const end = range.end > bounds.to ? bounds.to : range.end;
  if (start > end) return null;
  return { start, end };
}

/**
 * Clamp an applied sub-range filter (`from..to`) to the active outer window
 * (`bounds`) so a report filter cannot silently widen the query beyond the
 * selected window. Returns `null` if the filter is absent or disjoint.
 */
export function clampAppliedDateRange(
  range: { from: string; to: string } | null,
  bounds: { from: string; to: string } | null,
): { from: string; to: string } | null {
  if (!range) return null;
  if (!bounds) return range;
  const from = range.from < bounds.from ? bounds.from : range.from;
  const to = range.to > bounds.to ? bounds.to : range.to;
  if (from > to) return null;
  return { from, to };
}

const SHIPPING_ROWS_ALLOWED_KEYS = new Set<string>([
  "dateFrom",
  "dateTo",
  "basis",
  "carrier",
  "excludeCarriers",
  "inclusion",
  "exclusionReason",
  "sortBy",
  "sortDir",
  "page",
  "pageSize",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate an untrusted or constructed `PlotShipmentRowsInput` payload for URL
 * handoff. Rejects unknown/private keys, invalid date ranges, malformed carrier
 * shortcodes, and invalid `excludeCarriers` complements (fail-closed).
 */
function validateShippingRowsInput(raw: unknown): PlotShipmentRowsInput | null {
  if (!isPlainRecord(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (!SHIPPING_ROWS_ALLOWED_KEYS.has(key)) return null;
  }

  const parsed = plotShipmentRowsInputSchema.safeParse(raw);
  if (!parsed.success) return null;

  const data = parsed.data;
  if (data.carrier !== undefined) {
    const validCarrier =
      data.carrier === UNKNOWN_CARRIER_KEY ||
      data.carrier === OTHER_CARRIER_KEY ||
      isNamedCarrierKey(data.carrier);
    if (!validCarrier) return null;
  }

  if (data.carrier === OTHER_CARRIER_KEY) {
    if (!data.excludeCarriers || data.excludeCarriers.length === 0) {
      return null;
    }
  }

  if (data.excludeCarriers !== undefined) {
    if (data.carrier !== OTHER_CARRIER_KEY && data.excludeCarriers.length > 0) {
      return null;
    }
    for (const excluded of data.excludeCarriers) {
      if (!isNamedCarrierKey(excluded)) return null;
    }
  }

  if (
    data.exclusionReason !== undefined &&
    raw.inclusion !== undefined &&
    raw.inclusion !== "excluded"
  ) {
    return null;
  }

  const normalized: PlotShipmentRowsInput = {
    dateFrom: data.dateFrom,
    dateTo: data.dateTo,
    basis: data.basis,
    inclusion: data.exclusionReason ? "excluded" : data.inclusion,
    sortBy: data.sortBy,
    sortDir: data.sortDir,
    page: data.page,
    pageSize: data.pageSize,
  };
  if (data.carrier !== undefined) {
    normalized.carrier = data.carrier;
  }
  if (
    data.carrier === OTHER_CARRIER_KEY &&
    data.excludeCarriers &&
    data.excludeCarriers.length > 0
  ) {
    normalized.excludeCarriers = [...data.excludeCarriers];
  }
  if (data.exclusionReason !== undefined) {
    normalized.exclusionReason = data.exclusionReason;
  }
  return normalized;
}

/** Parse and validate a serialized `shippingRows` URL parameter; fails closed on any invalid input. */
export function parseShippingRowsParam(
  encoded: string,
): PlotShipmentRowsInput | null {
  if (!encoded || encoded.trim().length === 0) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(encoded);
  } catch {
    return null;
  }
  return validateShippingRowsInput(parsedJson);
}

/** Serialize a validated `PlotShipmentRowsInput` into a compact JSON URL parameter. */
export function encodeShippingRowsInput(
  input: PlotShipmentRowsInput,
): string | undefined {
  const validated = validateShippingRowsInput(input);
  if (!validated) return undefined;
  return JSON.stringify(validated);
}

/**
 * True when a `PlotShipmentRowsInput` carries an explicit row-level scope
 * (Unknown, Other, or named carrier, inclusion/exclusion filter, non-default
 * sort, or page > 1) that should transfer into Explore as `shippingRows`.
 */
export function hasShippingRowsScope(input: PlotShipmentRowsInput): boolean {
  return Boolean(
    input.carrier ||
    input.inclusion !== "all" ||
    input.exclusionReason ||
    input.sortBy !== "date" ||
    input.sortDir !== "desc" ||
    input.page > 1,
  );
}

/** Build the matching `/shipments/insights` search state for a transferred row scope. */
export function buildShipmentsInsightsSearchFromRowsInput(
  input: PlotShipmentRowsInput,
): ShipmentsInsightsSearch {
  return compactShipmentsInsightsSearch({
    from: input.dateFrom,
    to: input.dateTo,
    view: input.basis,
    carrier: input.carrier,
    excludeCarriers: isOtherCarrierKey(input.carrier)
      ? input.excludeCarriers
      : undefined,
    inclusion: input.inclusion,
    exclusion: input.exclusionReason,
    sortBy: input.sortBy,
    sortDir: input.sortDir,
    page: input.page,
  });
}

/**
 * Build a versioned `/explore` search payload carrying the full Shipping
 * Insights configuration: both the delivery-date timing panel and the
 * activity-date carrier volume panel, distinct date-basis report filters,
 * breakdown layout mode, carrier scope, and serialized `shippingRows` for
 * active row-level evidence scopes (Unknown, Other with exclusions, named,
 * inclusion/exclusion, and sorting).
 */
export function buildShippingExploreSearch(params: {
  from: string | undefined;
  to: string | undefined;
  granularity: PlotGranularity;
  isAllTime: boolean;
  timingSpec: ShipmentTimingViewSpec;
  breakdownMode: BreakdownDisplayMode;
  appliedCarrier: string | null;
  appliedCarrierLabel: string | null;
  appliedDeliveryRange: { from: string; to: string } | null;
  appliedActivityRange: { from: string; to: string } | null;
  rowsInput?: PlotShipmentRowsInput;
}): Record<string, string | undefined> {
  const isSyntheticCarrier =
    params.appliedCarrier !== null && !isNamedCarrierKey(params.appliedCarrier);

  const timingPanel: ExplorePanelState = {
    id: "p1",
    title: params.timingSpec.label,
    layout: "overlay",
    trendline: "none",
    compare: "none",
    series: isSyntheticCarrier
      ? [
          {
            seriesKey: "s0",
            metric: params.timingSpec.p50Metric,
            groupBy: "carrier",
            topN: 5,
          },
          {
            seriesKey: "s1",
            metric: params.timingSpec.p90Metric,
            groupBy: "carrier",
            topN: 5,
          },
        ]
      : [
          { seriesKey: "s0", metric: params.timingSpec.p50Metric },
          { seriesKey: "s1", metric: params.timingSpec.p90Metric },
        ],
  };

  const activityPanel: ExplorePanelState = {
    id: "p2",
    title: "Shipment volume by carrier",
    breakdown: params.breakdownMode,
    layout: params.breakdownMode === "trends" ? "overlay" : "breakdown",
    trendline: "none",
    compare:
      params.isAllTime && !params.appliedActivityRange
        ? "none"
        : "previous_period",
    series: [
      {
        seriesKey: "s0",
        metric: "shipment.count",
        groupBy: "carrier",
        topN: 5,
      },
    ],
  };

  const filters: ExploreReportFilter[] = [];
  if (isNamedCarrierKey(params.appliedCarrier)) {
    filters.push({
      id: `carrier:${params.appliedCarrier}`,
      filterKey: "carrier",
      value: params.appliedCarrier,
      label: `Carrier: ${params.appliedCarrierLabel ?? params.appliedCarrier}`,
    });
  }
  if (params.appliedDeliveryRange) {
    const label = formatHumanDateRange(
      params.appliedDeliveryRange.from,
      params.appliedDeliveryRange.to,
    );
    filters.push({
      id: `date:shipment_delivery:${params.appliedDeliveryRange.from}..${params.appliedDeliveryRange.to}`,
      label: `Delivery: ${label}`,
      dateSpan: {
        from: params.appliedDeliveryRange.from,
        to: params.appliedDeliveryRange.to,
        basis: "shipment_delivery",
        label,
      },
    });
  }
  if (params.appliedActivityRange) {
    const label = formatHumanDateRange(
      params.appliedActivityRange.from,
      params.appliedActivityRange.to,
    );
    filters.push({
      id: `date:shipment_activity:${params.appliedActivityRange.from}..${params.appliedActivityRange.to}`,
      label: `Activity: ${label}`,
      dateSpan: {
        from: params.appliedActivityRange.from,
        to: params.appliedActivityRange.to,
        basis: "shipment_activity",
        label,
      },
    });
  }

  const deskState: ExploreDeskState = {
    version: EXPLORE_URL_VERSION,
    deskLayout: "pair",
    panels: [timingPanel, activityPanel],
    activePanelId: "p1",
    from: params.from,
    to: params.to,
    granularity: params.granularity,
    compare: "none",
    filters,
    view: "chart",
    overlays: [],
    repairs: [],
  };

  const serialized = serializeExploreState(deskState);
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(serialized)) {
    if (value === undefined) continue;
    if (typeof value === "string" || typeof value === "number") {
      out[key] = String(value);
    }
  }
  if (params.rowsInput) {
    const validatedRows = validateShippingRowsInput(params.rowsInput);
    if (validatedRows && hasShippingRowsScope(validatedRows)) {
      out.shippingRows = JSON.stringify(validatedRows);
    }
  }
  return out;
}
