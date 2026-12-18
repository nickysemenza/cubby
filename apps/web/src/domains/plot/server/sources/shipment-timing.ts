import type { PlotSeriesOut } from "@cubby/schemas/plot";
import type { ShipmentObservationInput } from "@cubby/schemas/shipment-evidence";
import type { ShipmentPurpose } from "@cubby/schemas/shipment-fields";

import {
  classifyShipmentActivity,
  reconcileShipmentTimeline,
} from "~/domains/shipment/server/repo/timeline";
import { householdLocalDate, plainDateDaysBetween } from "~/lib/household-date";

import { OTHER_BUCKET, ROLLUP_BUCKET } from "../fold";
import { bucketKeyForDate } from "../spine";
import { plotSeries, round2, type PlotSourceContext } from "../types";

export const UNKNOWN_CARRIER_KEY = "__unknown_carrier__";
export const UNKNOWN_CARRIER_LABEL = "Unknown carrier";

export type ShipmentTimingBasis = "order" | "notice" | "carrier";

export type ShipmentTimingMetricId =
  | "shipment.order_to_delivery_p50_days"
  | "shipment.order_to_delivery_p90_days"
  | "shipment.notice_to_delivery_p50_days"
  | "shipment.notice_to_delivery_p90_days"
  | "shipment.transit_p50_hours"
  | "shipment.transit_p90_hours";

export type ShipmentTimingExclusionReason =
  | "missing_purchase_link"
  | "multiple_order_dates"
  | "notification_only_delivery"
  | "conflicting_delivery_dates"
  | "conflicting_delivery_times"
  | "undatable_delivery"
  | "coarse_delivery_time"
  | "label_only"
  | "missing_dispatch_notice"
  | "missing_carrier_possession"
  | "conflicting_possession_time"
  | "coarse_possession_time"
  | "negative_duration";

export type ShipmentTimingBasisInfo = {
  basis: ShipmentTimingBasis;
  quantile: 0.5 | 0.9;
};

export function parseTimingMetric(
  metric: string,
): ShipmentTimingBasisInfo | null {
  switch (metric) {
    case "shipment.order_to_delivery_p50_days":
      return { basis: "order", quantile: 0.5 };
    case "shipment.order_to_delivery_p90_days":
      return { basis: "order", quantile: 0.9 };
    case "shipment.notice_to_delivery_p50_days":
      return { basis: "notice", quantile: 0.5 };
    case "shipment.notice_to_delivery_p90_days":
      return { basis: "notice", quantile: 0.9 };
    case "shipment.transit_p50_hours":
      return { basis: "carrier", quantile: 0.5 };
    case "shipment.transit_p90_hours":
      return { basis: "carrier", quantile: 0.9 };
    default:
      return null;
  }
}

export interface ShipmentTimingObservationRecord {
  id: string;
  event: ShipmentObservationInput;
  superseded: boolean;
}

export interface ShipmentTimingInput {
  id: string;
  shortcode: string;
  name: string | null;
  trackingNumber: string | null;
  purpose: ShipmentPurpose;
  createdAt: Date;
  carrierKey: string;
  carrierLabel: string;
  carrierShortcode: string | null;
  carrierLogoUrl: string | null;
  merchantShortcode: string | null;
  merchantName: string | null;
  merchantLogoUrl: string | null;
  merchantCount: number;
  purchaseShortcode: string | null;
  purchaseDate: string | null;
  /** Distinct order dates linked to this shipment (e.g. via Purchase + ShipmentItem). */
  distinctOrderDates?: readonly string[];
  observations: readonly ShipmentTimingObservationRecord[];
}

export type OrderToDeliveryOutcome =
  | { eligible: true; days: number; legacyTimeBasis: boolean }
  | { eligible: false; reason: ShipmentTimingExclusionReason };

export type NoticeToDeliveryOutcome =
  | {
      eligible: true;
      days: number;
      dispatchSourceKind: "vendor_shipped" | "carrier_possession";
      dispatchTimeBasis: "stated_event" | "notification_received" | "legacy";
      legacyDeliveryTimeBasis: boolean;
    }
  | { eligible: false; reason: ShipmentTimingExclusionReason };

export type CarrierTransitOutcome =
  | { eligible: true; hours: number }
  | { eligible: false; reason: ShipmentTimingExclusionReason };

export interface EvaluatedShipmentTiming {
  input: ShipmentTimingInput;
  /** Deterministic delivery-cohort household day, or null if not an incoming delivered package. */
  cohortDay: string | null;
  /** Confirmed delivery household day (non-estimate, non-notification, non-conflicting). */
  deliveredDay: string | null;
  /** Authoritative exact delivery instant (UTC ISO) after compatible coarse sibling checks. */
  deliveredAt: string | null;
  deliveryLegacyTimeBasis: boolean;
  /** Earliest qualifying dispatch day (`vendor_shipped` or `carrier_possession`). */
  dispatchDay: string | null;
  dispatchSourceKind: "vendor_shipped" | "carrier_possession" | null;
  dispatchTimeBasis: "stated_event" | "notification_received" | "legacy" | null;
  /** Authoritative exact carrier possession instant (UTC ISO) after compatible coarse sibling checks. */
  carrierPossessionAt: string | null;
  carrierPossessionDay: string | null;
  shipmentStatus: string;
  activityDate: string;
  orderToDelivery: OrderToDeliveryOutcome;
  noticeToDelivery: NoticeToDeliveryOutcome;
  carrierTransit: CarrierTransitOutcome;
}

const PLAIN_DATE_RE = /^\d{4}-\d{2}-\d{2}$/u;
const LOCAL_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:[T ]|$)/u;

/** Extract a household calendar day from an observation time without inventing a timezone. */
export function observationCalendarDay(
  time: ShipmentObservationInput["time"],
): string | null {
  if (time.kind === "instant") {
    const ms = Date.parse(time.value);
    if (!Number.isFinite(ms)) return null;
    return householdLocalDate(new Date(ms));
  }
  if (time.kind === "date") {
    return PLAIN_DATE_RE.test(time.value) ? time.value : null;
  }
  if (time.kind === "local") {
    const match = LOCAL_DATE_PREFIX_RE.exec(time.value.trim());
    return match?.[1] ?? null;
  }
  return null;
}

function observationExactInstant(
  time: ShipmentObservationInput["time"],
): { iso: string; ms: number; day: string } | null {
  if (time.kind !== "instant") return null;
  const ms = Date.parse(time.value);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return {
    iso: date.toISOString(),
    ms,
    day: householdLocalDate(date),
  };
}

/** Linearly interpolated percentile (R-7), preserving exact 0 values. */
export function interpolatedPercentile(
  values: readonly number[],
  p: number,
): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return round2(sorted[0]!);
  const pos = (sorted.length - 1) * p;
  const low = Math.floor(pos);
  const high = Math.ceil(pos);
  const weight = pos - low;
  const interp = sorted[low]! * (1 - weight) + sorted[high]! * weight;
  return round2(interp);
}

interface DeliveryResolution {
  hasAnyNonEstimate: boolean;
  cohortDay: string | null;
  confirmedDay: string | null;
  confirmedLegacyTimeBasis: boolean;
  dayExclusion: ShipmentTimingExclusionReason | null;
  exactInstant: { iso: string; ms: number; day: string } | null;
  exactExclusion: ShipmentTimingExclusionReason | null;
}

function resolveDelivery(
  events: readonly ShipmentObservationInput[],
  windowFrom?: string,
  windowTo?: string,
): DeliveryResolution {
  const nonEstimate = events.filter(
    (event) => event.kind === "delivered" && event.timeBasis !== "estimate",
  );
  if (nonEstimate.length === 0) {
    return {
      hasAnyNonEstimate: false,
      cohortDay: null,
      confirmedDay: null,
      confirmedLegacyTimeBasis: false,
      dayExclusion: null,
      exactInstant: null,
      exactExclusion: null,
    };
  }

  const confirmed = nonEstimate.filter(
    (event) => event.timeBasis !== "notification_received",
  );

  // Notification-only delivery: belongs to the coverage cohort on its notification day,
  // but is excluded from duration calculations.
  if (confirmed.length === 0) {
    const noticeDays = [
      ...new Set(
        nonEstimate
          .map((event) => observationCalendarDay(event.time))
          .filter((day): day is string => day !== null),
      ),
    ].sort();
    const cohortDay = pickCohortDay(noticeDays, windowFrom, windowTo);
    return {
      hasAnyNonEstimate: true,
      cohortDay,
      confirmedDay: null,
      confirmedLegacyTimeBasis: false,
      dayExclusion: "notification_only_delivery",
      exactInstant: null,
      exactExclusion: "notification_only_delivery",
    };
  }

  const confirmedDays = new Set<string>();
  const exactByIso = new Map<
    string,
    { iso: string; ms: number; day: string }
  >();
  const coarseDays = new Set<string>();
  let hasLegacy = false;

  for (const event of confirmed) {
    if (event.timeBasis === undefined) hasLegacy = true;
    const day = observationCalendarDay(event.time);
    if (day !== null) confirmedDays.add(day);
    const exact = observationExactInstant(event.time);
    if (exact) {
      exactByIso.set(exact.iso, exact);
    } else if (day !== null) {
      coarseDays.add(day);
    }
  }

  const sortedDays = [...confirmedDays].sort();
  if (sortedDays.length === 0) {
    // All confirmed deliveries are undated; check if a notification delivery gives a cohort day.
    const fallbackDays = [
      ...new Set(
        nonEstimate
          .map((event) => observationCalendarDay(event.time))
          .filter((day): day is string => day !== null),
      ),
    ].sort();
    return {
      hasAnyNonEstimate: true,
      cohortDay: pickCohortDay(fallbackDays, windowFrom, windowTo),
      confirmedDay: null,
      confirmedLegacyTimeBasis: hasLegacy,
      dayExclusion: "undatable_delivery",
      exactInstant: null,
      exactExclusion: "coarse_delivery_time",
    };
  }

  if (sortedDays.length > 1) {
    return {
      hasAnyNonEstimate: true,
      cohortDay: pickCohortDay(sortedDays, windowFrom, windowTo),
      confirmedDay: null,
      confirmedLegacyTimeBasis: hasLegacy,
      dayExclusion: "conflicting_delivery_dates",
      exactInstant: null,
      exactExclusion: "conflicting_delivery_times",
    };
  }

  const confirmedDay = sortedDays[0]!;
  // Calendar-day delivery is unambiguous. Now check exact instant eligibility:
  // prefer authoritative exact instant over compatible coarse siblings ONLY after conflict checks.
  const exactInstants = [...exactByIso.values()].sort((a, b) => a.ms - b.ms);
  if (exactInstants.length === 0) {
    return {
      hasAnyNonEstimate: true,
      cohortDay: confirmedDay,
      confirmedDay,
      confirmedLegacyTimeBasis: hasLegacy,
      dayExclusion: null,
      exactInstant: null,
      exactExclusion: "coarse_delivery_time",
    };
  }

  if (exactInstants.length > 1) {
    return {
      hasAnyNonEstimate: true,
      cohortDay: confirmedDay,
      confirmedDay,
      confirmedLegacyTimeBasis: hasLegacy,
      dayExclusion: null,
      exactInstant: null,
      exactExclusion: "conflicting_delivery_times",
    };
  }

  const exact = exactInstants[0]!;
  // Check coarse siblings agree on the household calendar day (already guaranteed by sortedDays.length === 1,
  // but checked explicitly for defensive clarity).
  const incompatibleCoarse = [...coarseDays].some((day) => day !== exact.day);
  if (incompatibleCoarse) {
    return {
      hasAnyNonEstimate: true,
      cohortDay: confirmedDay,
      confirmedDay,
      confirmedLegacyTimeBasis: hasLegacy,
      dayExclusion: null,
      exactInstant: null,
      exactExclusion: "conflicting_delivery_times",
    };
  }

  return {
    hasAnyNonEstimate: true,
    cohortDay: confirmedDay,
    confirmedDay,
    confirmedLegacyTimeBasis: hasLegacy,
    dayExclusion: null,
    exactInstant: exact,
    exactExclusion: null,
  };
}

/** Pick one deterministic cohort day (preferring the latest in-window day when conflicting). */
function pickCohortDay(
  sortedDays: readonly string[],
  windowFrom?: string,
  windowTo?: string,
): string | null {
  if (sortedDays.length === 0) return null;
  if (windowFrom && windowTo) {
    const inWindow = sortedDays.filter(
      (day) => day >= windowFrom && day <= windowTo,
    );
    if (inWindow.length > 0) return inWindow.at(-1)!;
  }
  return sortedDays.at(-1)!;
}

interface PossessionResolution {
  exactInstant: { iso: string; ms: number; day: string } | null;
  day: string | null;
  exclusion: ShipmentTimingExclusionReason | null;
}

function resolveCarrierPossession(
  events: readonly ShipmentObservationInput[],
): PossessionResolution {
  const nonEstimate = events.filter(
    (event) =>
      event.kind === "carrier_possession" && event.timeBasis !== "estimate",
  );
  if (nonEstimate.length === 0) {
    return {
      exactInstant: null,
      day: null,
      exclusion: "missing_carrier_possession",
    };
  }

  const confirmed = nonEstimate.filter(
    (event) => event.timeBasis !== "notification_received",
  );
  if (confirmed.length === 0) {
    const days = nonEstimate
      .map((event) => observationCalendarDay(event.time))
      .filter((day): day is string => day !== null)
      .sort();
    return {
      exactInstant: null,
      day: days[0] ?? null,
      exclusion: "coarse_possession_time",
    };
  }

  const exactByIso = new Map<
    string,
    { iso: string; ms: number; day: string }
  >();
  const coarseDays = new Set<string>();
  const allDays = new Set<string>();

  for (const event of confirmed) {
    const day = observationCalendarDay(event.time);
    if (day !== null) allDays.add(day);
    const exact = observationExactInstant(event.time);
    if (exact) {
      exactByIso.set(exact.iso, exact);
    } else if (day !== null) {
      coarseDays.add(day);
    }
  }

  const earliestDay = [...allDays].sort()[0] ?? null;
  const exactInstants = [...exactByIso.values()].sort((a, b) => a.ms - b.ms);
  if (exactInstants.length === 0) {
    return {
      exactInstant: null,
      day: earliestDay,
      exclusion: "coarse_possession_time",
    };
  }

  const earliestExact = exactInstants[0]!;
  // A coarse sibling dated earlier than the earliest exact instant conflicts with
  // using that exact instant as the start of carrier possession.
  const earlierCoarse = [...coarseDays].some((day) => day < earliestExact.day);
  if (earlierCoarse) {
    return {
      exactInstant: null,
      day: earliestDay,
      exclusion: "conflicting_possession_time",
    };
  }

  return {
    exactInstant: earliestExact,
    day: earliestExact.day,
    exclusion: null,
  };
}

interface DispatchResolution {
  day: string | null;
  sourceKind: "vendor_shipped" | "carrier_possession" | null;
  timeBasis: "stated_event" | "notification_received" | "legacy" | null;
  hasLabelOnly: boolean;
}

function resolveDispatchNotice(
  events: readonly ShipmentObservationInput[],
): DispatchResolution {
  const candidates: Array<{
    day: string;
    sourceKind: "vendor_shipped" | "carrier_possession";
    timeBasis: "stated_event" | "notification_received" | "legacy";
    basisRank: number;
  }> = [];
  let hasLabel = false;

  for (const event of events) {
    if (event.timeBasis === "estimate") continue;
    if (event.kind === "label_created") {
      hasLabel = true;
      continue;
    }
    if (event.kind !== "vendor_shipped" && event.kind !== "carrier_possession")
      continue;
    const day = observationCalendarDay(event.time);
    if (!day) continue;
    const timeBasis =
      event.timeBasis === "stated_event"
        ? "stated_event"
        : event.timeBasis === "notification_received"
          ? "notification_received"
          : "legacy";
    const basisRank =
      timeBasis === "stated_event" ? 0 : timeBasis === "legacy" ? 1 : 2;
    candidates.push({
      day,
      sourceKind: event.kind,
      timeBasis,
      basisRank,
    });
  }

  if (candidates.length === 0) {
    return {
      day: null,
      sourceKind: null,
      timeBasis: null,
      hasLabelOnly: hasLabel,
    };
  }

  candidates.sort(
    (a, b) =>
      a.day.localeCompare(b.day) ||
      a.basisRank - b.basisRank ||
      a.sourceKind.localeCompare(b.sourceKind),
  );
  const first = candidates[0]!;
  return {
    day: first.day,
    sourceKind: first.sourceKind,
    timeBasis: first.timeBasis,
    hasLabelOnly: false,
  };
}

/**
 * Evaluate all three shipment timing definitions on one shipment from its live
 * non-superseded observations. Pure and deterministic — safe for unit tests
 * and shared by both `shipment.ts` plot series and `shipment-rows.ts` drills.
 */
export function evaluateShipmentTiming(
  input: ShipmentTimingInput,
  window?: { dateFrom: string; dateTo: string },
): EvaluatedShipmentTiming {
  const timeline = reconcileShipmentTimeline(input.observations);
  const events = timeline.map((item) => item.event);
  const delivery = resolveDelivery(events, window?.dateFrom, window?.dateTo);
  const possession = resolveCarrierPossession(events);
  const dispatch = resolveDispatchNotice(events);

  const { shipmentStatus, activityDate } = classifyShipmentActivity(
    timeline,
    input.createdAt,
    delivery.exactInstant?.iso ?? null,
  );

  // Only incoming packages enter delivery-timing cohorts.
  const cohortDay = input.purpose === "incoming" ? delivery.cohortDay : null;

  // 1. Order to package delivery (calendar days from Purchase.date to confirmed delivery day)
  const orderDates = [
    ...new Set([
      ...(input.purchaseDate && PLAIN_DATE_RE.test(input.purchaseDate)
        ? [input.purchaseDate]
        : []),
      ...(input.distinctOrderDates ?? []).filter((d) => PLAIN_DATE_RE.test(d)),
    ]),
  ].sort();

  let orderToDelivery: OrderToDeliveryOutcome;
  if (orderDates.length > 1) {
    orderToDelivery = { eligible: false, reason: "multiple_order_dates" };
  } else if (orderDates.length === 0) {
    orderToDelivery = { eligible: false, reason: "missing_purchase_link" };
  } else if (delivery.dayExclusion) {
    orderToDelivery = { eligible: false, reason: delivery.dayExclusion };
  } else if (!delivery.confirmedDay) {
    orderToDelivery = { eligible: false, reason: "undatable_delivery" };
  } else {
    const days = plainDateDaysBetween(orderDates[0]!, delivery.confirmedDay);
    if (days < 0) {
      orderToDelivery = { eligible: false, reason: "negative_duration" };
    } else {
      orderToDelivery = {
        eligible: true,
        days,
        legacyTimeBasis: delivery.confirmedLegacyTimeBasis,
      };
    }
  }

  // 2. Shipping notice to delivery (calendar days from first qualifying dispatch notice to confirmed delivery day)
  let noticeToDelivery: NoticeToDeliveryOutcome;
  if (delivery.dayExclusion) {
    noticeToDelivery = { eligible: false, reason: delivery.dayExclusion };
  } else if (!delivery.confirmedDay) {
    noticeToDelivery = { eligible: false, reason: "undatable_delivery" };
  } else if (!dispatch.day || !dispatch.sourceKind || !dispatch.timeBasis) {
    noticeToDelivery = {
      eligible: false,
      reason: dispatch.hasLabelOnly ? "label_only" : "missing_dispatch_notice",
    };
  } else {
    const days = plainDateDaysBetween(dispatch.day, delivery.confirmedDay);
    if (days < 0) {
      noticeToDelivery = { eligible: false, reason: "negative_duration" };
    } else {
      noticeToDelivery = {
        eligible: true,
        days,
        dispatchSourceKind: dispatch.sourceKind,
        dispatchTimeBasis: dispatch.timeBasis,
        legacyDeliveryTimeBasis: delivery.confirmedLegacyTimeBasis,
      };
    }
  }

  // 3. Verified carrier transit (exact hours from carrier possession to delivery)
  let carrierTransit: CarrierTransitOutcome;
  if (delivery.exactExclusion) {
    carrierTransit = { eligible: false, reason: delivery.exactExclusion };
  } else if (!delivery.exactInstant) {
    carrierTransit = { eligible: false, reason: "coarse_delivery_time" };
  } else if (possession.exclusion) {
    carrierTransit = { eligible: false, reason: possession.exclusion };
  } else if (!possession.exactInstant) {
    carrierTransit = { eligible: false, reason: "coarse_possession_time" };
  } else {
    const hours =
      (delivery.exactInstant.ms - possession.exactInstant.ms) / 3_600_000;
    if (!Number.isFinite(hours) || hours < 0) {
      carrierTransit = { eligible: false, reason: "negative_duration" };
    } else {
      carrierTransit = { eligible: true, hours };
    }
  }

  return {
    input,
    cohortDay,
    deliveredDay: delivery.confirmedDay,
    deliveredAt: delivery.exactInstant?.iso ?? null,
    deliveryLegacyTimeBasis: delivery.confirmedLegacyTimeBasis,
    dispatchDay: dispatch.day,
    dispatchSourceKind: dispatch.sourceKind,
    dispatchTimeBasis: dispatch.timeBasis,
    carrierPossessionAt: possession.exactInstant?.iso ?? null,
    carrierPossessionDay: possession.day,
    shipmentStatus,
    activityDate,
    orderToDelivery,
    noticeToDelivery,
    carrierTransit,
  };
}

interface TimingAccumulator {
  all: number[];
  buckets: number[][];
  eligibleCounts: number[];
  exclusions: Map<string, number>;
}

function createAccumulator(bucketCount: number): TimingAccumulator {
  return {
    all: [],
    buckets: Array.from({ length: bucketCount }, () => []),
    eligibleCounts: Array.from({ length: bucketCount }, () => 0),
    exclusions: new Map<string, number>(),
  };
}

function addObservation(
  acc: TimingAccumulator,
  bucketIndex: number,
  outcome:
    | { eligible: true; value: number }
    | { eligible: false; reason: string },
) {
  acc.eligibleCounts[bucketIndex] = (acc.eligibleCounts[bucketIndex] ?? 0) + 1;
  if (outcome.eligible) {
    acc.all.push(outcome.value);
    acc.buckets[bucketIndex]!.push(outcome.value);
  } else {
    acc.exclusions.set(
      outcome.reason,
      (acc.exclusions.get(outcome.reason) ?? 0) + 1,
    );
  }
}

function mergeAccumulators(
  target: TimingAccumulator,
  source: TimingAccumulator,
) {
  target.all.push(...source.all);
  for (let i = 0; i < source.buckets.length; i++) {
    target.buckets[i]!.push(...source.buckets[i]!);
    target.eligibleCounts[i] =
      (target.eligibleCounts[i] ?? 0) + (source.eligibleCounts[i] ?? 0);
  }
  for (const [reason, count] of source.exclusions.entries()) {
    target.exclusions.set(reason, (target.exclusions.get(reason) ?? 0) + count);
  }
}

function extractOutcome(
  fact: EvaluatedShipmentTiming,
  basis: ShipmentTimingBasis,
): { eligible: true; value: number } | { eligible: false; reason: string } {
  if (basis === "order") {
    return fact.orderToDelivery.eligible
      ? { eligible: true, value: fact.orderToDelivery.days }
      : { eligible: false, reason: fact.orderToDelivery.reason };
  }
  if (basis === "notice") {
    return fact.noticeToDelivery.eligible
      ? { eligible: true, value: fact.noticeToDelivery.days }
      : { eligible: false, reason: fact.noticeToDelivery.reason };
  }
  return fact.carrierTransit.eligible
    ? { eligible: true, value: fact.carrierTransit.hours }
    : { eligible: false, reason: fact.carrierTransit.reason };
}

/**
 * Fold evaluated shipment timing facts onto the query's time spine, preserving
 * per-bucket sampleCounts, eligibleCounts, exclusions, quality, Other (pooled
 * from underlying samples, never averaged percentiles), and Unknown carrier.
 */
export function buildShipmentTimingSeries(
  ctx: PlotSourceContext,
  facts: readonly EvaluatedShipmentTiming[],
  basis: ShipmentTimingBasis,
  quantile: 0.5 | 0.9,
): PlotSeriesOut[] {
  const bucketCount = ctx.spine.buckets.length;
  const overall = createAccumulator(bucketCount);
  const byCarrier = new Map<
    string,
    { label: string; acc: TimingAccumulator }
  >();
  const grouped = ctx.request.groupBy === "carrier";
  const { effectiveDateFrom: from, effectiveDateTo: to } = ctx.spine;

  for (const fact of facts) {
    if (fact.cohortDay === null) continue;
    if (fact.cohortDay < from || fact.cohortDay > to) continue;
    const index = ctx.spine.indexByKey.get(
      bucketKeyForDate(fact.cohortDay, ctx.granularity),
    );
    if (index === undefined) continue;

    const outcome = extractOutcome(fact, basis);
    addObservation(overall, index, outcome);

    if (!grouped) continue;
    let carrier = byCarrier.get(fact.input.carrierKey);
    if (!carrier) {
      carrier = {
        label: fact.input.carrierLabel,
        acc: createAccumulator(bucketCount),
      };
      byCarrier.set(fact.input.carrierKey, carrier);
    }
    addObservation(carrier.acc, index, outcome);
  }

  const summarize = (acc: TimingAccumulator) => {
    const sampleCounts = acc.buckets.map((b) => b.length);
    const eligibleCounts = [...acc.eligibleCounts];
    const exclusions = [...acc.exclusions.entries()]
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([reason, count]) => ({ reason, count }));
    const quality = sampleCounts.map((sampleCount, i) => {
      const eligible = eligibleCounts[i] ?? 0;
      if (sampleCount === 0) return "missing" as const;
      if (sampleCount < eligible || ctx.spine.buckets[i]?.isPartial) {
        return "partial" as const;
      }
      return "observed" as const;
    });
    return {
      values: acc.buckets.map((bucket) =>
        interpolatedPercentile(bucket, quantile),
      ),
      total: interpolatedPercentile(acc.all, quantile),
      count: acc.all.length,
      meta: {
        sampleCount: acc.all.length,
        sampleCounts,
        eligibleCounts,
        exclusions,
        quality,
      },
    };
  };

  const summary = plotSeries(ctx, summarize(overall));
  if (!grouped) return [summary];

  const unresolved = byCarrier.get(UNKNOWN_CARRIER_KEY);
  byCarrier.delete(UNKNOWN_CARRIER_KEY);

  const cohortTotal = (acc: TimingAccumulator) =>
    acc.eligibleCounts.reduce((sum, n) => sum + n, 0);

  const sortedNamed = [...byCarrier.entries()].sort(
    ([aKey, a], [bKey, b]) =>
      b.acc.all.length - a.acc.all.length ||
      cohortTotal(b.acc) - cohortTotal(a.acc) ||
      aKey.localeCompare(bKey),
  );

  const topN = ctx.request.topN ?? 6;
  const kept = sortedNamed.slice(0, topN);
  const folded = sortedNamed.slice(topN);

  const series: PlotSeriesOut[] = kept.map(([key, carrier], rank) =>
    plotSeries(ctx, {
      ...summarize(carrier.acc),
      id: `${ctx.requestId}:${key}`,
      label: carrier.label,
      breakdownKey: key,
      breakdownLabel: carrier.label,
      path: [{ dimension: "carrier", key, label: carrier.label }],
      rank,
      role: "named",
    }),
  );

  if (folded.length > 0) {
    const otherAcc = createAccumulator(bucketCount);
    for (const [, carrier] of folded) {
      mergeAccumulators(otherAcc, carrier.acc);
    }
    const otherLabel = `Other (${folded.length})`;
    series.push(
      plotSeries(ctx, {
        ...summarize(otherAcc),
        id: `${ctx.requestId}:${OTHER_BUCKET}`,
        label: otherLabel,
        breakdownKey: OTHER_BUCKET,
        breakdownLabel: otherLabel,
        path: [{ dimension: "carrier", key: OTHER_BUCKET, label: otherLabel }],
        rank: 0,
        role: "other",
      }),
    );
  }

  if (unresolved) {
    series.push(
      plotSeries(ctx, {
        ...summarize(unresolved.acc),
        id: `${ctx.requestId}:${UNKNOWN_CARRIER_KEY}`,
        label: unresolved.label,
        breakdownKey: UNKNOWN_CARRIER_KEY,
        breakdownLabel: unresolved.label,
        path: [
          {
            dimension: "carrier",
            key: UNKNOWN_CARRIER_KEY,
            label: unresolved.label,
          },
        ],
        rank: 0,
        role: "unresolved",
      }),
    );
  }

  series.push({
    ...summary,
    id: `${ctx.requestId}:${ROLLUP_BUCKET}`,
    role: "rollup",
    rank: 0,
    breakdownKey: ROLLUP_BUCKET,
    breakdownLabel: "Total",
  });

  return series;
}
