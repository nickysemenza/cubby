import type {
  PlotMetricId,
  PlotQueryOutput,
  PlotSeriesOut,
  PlotUnit,
} from "@cubby/schemas/plot";

import {
  formatPlotDelta,
  formatPlotValue,
} from "~/domains/plot/ui/plot-format";
import { splitRollupSeries } from "~/domains/plot/ui/plot-layout";
import { formatCount, formatPercent } from "~/lib/number-format";

export type ShipmentTimingViewId = "order" | "notice" | "carrier";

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

export function extractTimingSummary(
  data: PlotQueryOutput | undefined,
  spec: ShipmentTimingViewSpec,
): {
  overall: TimingSummaryStats;
  byCarrier: Map<string, CarrierTimingStats>;
} {
  const { plotted, rollups } = splitRollupSeries(data?.series ?? []);
  const rollupP50 =
    rollups.find((s) => s.metric === spec.p50Metric) ??
    plotted.find((s) => s.metric === spec.p50Metric && s.breakdownKey === null);
  const rollupP90 =
    rollups.find((s) => s.metric === spec.p90Metric) ??
    plotted.find((s) => s.metric === spec.p90Metric && s.breakdownKey === null);

  const sampleCount = rollupP50?.meta?.sampleCount ?? rollupP50?.count ?? 0;
  const cohortCount = Math.max(
    sampleCount,
    sumArray(rollupP50?.meta?.eligibleCounts),
  );
  const overall: TimingSummaryStats = {
    p50: rollupP50?.total ?? null,
    p90: rollupP90?.total ?? null,
    sampleCount,
    cohortCount,
    coverageShare: cohortCount > 0 ? sampleCount / cohortCount : null,
    exclusions: rollupP50?.meta?.exclusions ?? [],
    perBucketSamples: rollupP50?.meta?.sampleCounts ?? [],
    perBucketCohort: rollupP50?.meta?.eligibleCounts ?? [],
  };

  const p90ByKey = new Map<string, PlotSeriesOut>();
  for (const s of plotted) {
    if (s.metric === spec.p90Metric && s.breakdownKey !== null) {
      p90ByKey.set(s.breakdownKey, s);
    }
  }

  const byCarrier = new Map<string, CarrierTimingStats>();
  for (const s of plotted) {
    if (s.metric !== spec.p50Metric || s.breakdownKey === null) continue;
    const p90Series = p90ByKey.get(s.breakdownKey);
    const sCount = s.meta?.sampleCount ?? s.count ?? 0;
    const cCount = Math.max(sCount, sumArray(s.meta?.eligibleCounts));
    byCarrier.set(s.breakdownKey, {
      key: s.breakdownKey,
      label: s.label,
      role: s.role,
      p50: s.total,
      p90: p90Series?.total ?? null,
      sampleCount: sCount,
      cohortCount: cCount,
      coverageShare: cCount > 0 ? sCount / cCount : null,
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
  volumeCount: number;
  volumeShare: number;
  volumeCompareCount: number | null;
  volumeDeltaText: string | null;
  volumeDeltaPctText: string | null;
  volumeDeltaDirection: "up" | "down" | "flat" | null;
  p50: number | null;
  p90: number | null;
  timingSampleCount: number;
  timingCohortCount: number;
  timingCoverageShare: number | null;
  /** Underlying volume series for inspection / drill when clicked. */
  volumeSeries: PlotSeriesOut | null;
}

/**
 * Merge carrier volume/share/change (`shipment.count`) with sample-backed
 * timing (`order`, `notice`, or `carrier`) into one ranked table, preserving
 * `Other` and `Unassigned` (`__unknown_carrier__`) separately at the bottom.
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
} {
  const { plotted, rollups } = splitRollupSeries(
    input.volumeData?.series ?? [],
  );
  const totalShipments =
    rollups[0]?.total ?? plotted.reduce((sum, s) => sum + (s.total ?? 0), 0);

  const volumeByKey = new Map<string, PlotSeriesOut>();
  for (const s of plotted) {
    if (s.breakdownKey !== null) volumeByKey.set(s.breakdownKey, s);
  }

  const allKeys = new Set<string>([
    ...volumeByKey.keys(),
    ...input.timingByCarrier.keys(),
  ]);

  const rows: RankedCarrierRow[] = [];
  for (const key of allKeys) {
    const vol = volumeByKey.get(key) ?? null;
    const timing = input.timingByCarrier.get(key) ?? null;
    const role = vol?.role ?? timing?.role ?? "named";
    const label = vol?.label ?? timing?.label ?? key;
    const volumeCount = vol?.total ?? 0;
    const volumeCompareCount = vol?.compareTotal ?? null;
    const delta =
      volumeCompareCount !== null
        ? formatPlotDelta(volumeCount, volumeCompareCount, "count")
        : null;

    rows.push({
      key,
      label,
      role,
      color: vol ? input.resolveColor(vol) : input.fallbackColor,
      volumeCount,
      volumeShare: totalShipments > 0 ? volumeCount / totalShipments : 0,
      volumeCompareCount,
      volumeDeltaText: delta?.text ?? null,
      volumeDeltaPctText: delta?.pctText ?? null,
      volumeDeltaDirection: delta?.direction ?? null,
      p50: timing?.p50 ?? null,
      p90: timing?.p90 ?? null,
      timingSampleCount: timing?.sampleCount ?? 0,
      timingCohortCount: timing?.cohortCount ?? 0,
      timingCoverageShare: timing?.coverageShare ?? null,
      volumeSeries: vol,
    });
  }

  const roleOrder = (role: PlotSeriesOut["role"]) =>
    role === "named" ? 0 : role === "other" ? 1 : 2;

  rows.sort(
    (a, b) =>
      roleOrder(a.role) - roleOrder(b.role) ||
      b.volumeCount - a.volumeCount ||
      b.timingSampleCount - a.timingSampleCount ||
      a.label.localeCompare(b.label),
  );

  return {
    rows,
    totalShipments,
    topNamedCarrier: rows.find((r) => r.role === "named") ?? null,
    unknownCarrier: rows.find((r) => r.role === "unresolved") ?? null,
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
  if (!data) return undefined;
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
