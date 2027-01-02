import {
  shipmentEstimateBounds,
  type ShipmentEstimateBounds,
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import type {
  EffectiveDeliveryStatus,
  ShipmentDeliveryStatus,
} from "@cubby/schemas/shipment-fields";
import { HOUSEHOLD_TIMEZONE } from "@cubby/schemas/values/client-constants";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  isoTimestampSql,
  textArrayParam,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import type { OrderShipmentMatch as OrderShipmentMatchPort } from "~/server/entity-kernel/ports";

import { formatDeliveryEstimateBounds } from "./estimate";

/**
 * One Shipment's delivery progress derived from its current observations.
 * `null` means the parcel was cancelled or returned and no longer counts.
 */
export type { EffectiveDeliveryStatus };

/** A parcel with no scan this long past its creation, last event and ETA is stale. */
const STALE_SHIPMENT_DAYS = 30;

export type ShipmentDeliveryState = {
  id: string;
  shortcode: string;
  purchaseId: string | null;
  trackingNumber: string | null;
  status: ShipmentDeliveryStatus | null;
  /** `stale` parcels drop out of active views; history is unchanged. */
  lifecycle: "active" | "stale" | "closed";
  lastEventDay: string | null;
  etaDay: string | null;
  etaWindow: string | null;
  etaBounds: ShipmentEstimateBounds | null;
};

export const etaCandidateSchema = z.object({
  day: z.string(),
  rawStatus: z.string().nullable().optional(),
  timeKind: z.string().nullable().optional(),
  timeValue: z.string().nullable().optional(),
  bounds: shipmentEstimateBounds.nullable().optional(),
  carrier: z.boolean().optional(),
});
export type EtaCandidate = z.infer<typeof etaCandidateSchema>;

export const stateRow = z.object({
  id: z.string(),
  shortcode: z.string(),
  purchaseId: z.string().nullable(),
  trackingNumber: z.string().nullable(),
  createdDay: z.string(),
  latestKind: z.string().nullable(),
  lastEventDay: z.string().nullable(),
  etaDay: z.string().nullable(),
  etaCandidates: z.array(etaCandidateSchema).nullable().optional(),
  delivered: z.boolean().nullable(),
  closed: z.boolean().nullable(),
});

function formatTwelveHour(hour24: number, minute: number): string {
  const period = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${String(minute).padStart(2, "0")} ${period}`;
}

function parseClockMinutes(
  hourRaw: string,
  minuteRaw: string | undefined,
  meridiemRaw: string,
): { label: string; minutes: number } | null {
  const hour = Number(hourRaw);
  const minute = Number(minuteRaw ?? "0");
  if (hour < 1 || hour > 12 || minute < 0 || minute > 59) return null;
  const isPm = meridiemRaw.toLowerCase().startsWith("p");
  const period = isPm ? "PM" : "AM";
  const hour24 = (hour % 12) + (isPm ? 12 : 0);
  return {
    label: `${hour}:${String(minute).padStart(2, "0")} ${period}`,
    minutes: hour24 * 60 + minute,
  };
}

function normalizeClockToken(
  hourRaw: string,
  minuteRaw: string | undefined,
  meridiemRaw: string,
): string | null {
  return parseClockMinutes(hourRaw, minuteRaw, meridiemRaw)?.label ?? null;
}

const CLOCK_PART = String.raw`(\d{1,2})(?::(\d{2}))?\s*([ap](?:\.?\s?m\.?)?)`;
const EXPLICIT_RANGE_PATTERN = new RegExp(
  String.raw`(?:between\s+)?\b${CLOCK_PART}\s*(?:[-\u2013\u2014]|\bto\b|\band\b)\s*${CLOCK_PART}\b`,
  "iu",
);
const DEADLINE_CLOCK_PATTERN = new RegExp(
  String.raw`\b(by|before)\s+${CLOCK_PART}\b`,
  "iu",
);
const LOCAL_CLOCK_PATTERN =
  /^\d{4}-\d{2}-\d{2}[T ](\d{2}):(\d{2})(?::\d{2})?$/u;

function explicitEtaClock(raw: string): {
  label: string;
  startMinutes: number | null;
  endMinutes: number | null;
} | null {
  const range = EXPLICIT_RANGE_PATTERN.exec(raw);
  if (range) {
    const start = parseClockMinutes(range[1]!, range[2], range[3]!);
    const end = parseClockMinutes(range[4]!, range[5], range[6]!);
    if (start && end) {
      return {
        label: `${start.label} – ${end.label}`,
        startMinutes: start.minutes < end.minutes ? start.minutes : null,
        endMinutes: start.minutes < end.minutes ? end.minutes : null,
      };
    }
  }

  const deadline = DEADLINE_CLOCK_PATTERN.exec(raw);
  if (!deadline) return null;
  const clock = normalizeClockToken(deadline[2]!, deadline[3], deadline[4]!);
  return clock
    ? {
        label: `${deadline[1]!.toLowerCase()} ${clock}`,
        startMinutes: null,
        endMinutes: null,
      }
    : null;
}

function fallbackEtaClock(candidate: EtaCandidate): string | null {
  if (candidate.timeKind !== "local" || !candidate.timeValue) return null;
  const match = LOCAL_CLOCK_PATTERN.exec(candidate.timeValue);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  if ((hour === 0 && minute === 0) || (hour === 23 && minute === 59))
    return null;
  return formatTwelveHour(hour, minute);
}

/** Use the newest explicit revision on the selected day, even if it narrows
 * a range to a deadline. A bare date or timestamp poll supplies a fallback. */
export function resolveDeliveryEstimate(
  etaDay: string | null,
  candidates: readonly EtaCandidate[] | null | undefined,
): {
  bounds: ShipmentEstimateBounds | null;
  window: string | null;
  windowStart: string | null;
  windowEnd: string | null;
} {
  const onDay =
    candidates?.filter((candidate) => candidate.day === etaDay) ?? [];
  const carrier = onDay.filter((candidate) => candidate.carrier);
  const sameDay = carrier.length ? carrier : onDay;
  for (const candidate of sameDay) {
    const bounds = candidate.bounds ?? null;
    const dates = formatDeliveryEstimateBounds(bounds);
    const clock = explicitEtaClock(candidate.rawStatus ?? "");
    if (bounds || clock) {
      let windowStart: string | null = null;
      let windowEnd: string | null = null;
      if (
        etaDay &&
        /^\d{4}-\d{2}-\d{2}$/u.test(etaDay) &&
        clock?.startMinutes != null &&
        clock.endMinutes != null &&
        clock.startMinutes < clock.endMinutes
      ) {
        const start = householdDateTime(etaDay, clock.startMinutes);
        const end = householdDateTime(etaDay, clock.endMinutes);
        if (start.getTime() < end.getTime()) {
          windowStart = start.toISOString();
          windowEnd = end.toISOString();
        }
      }
      return {
        bounds,
        window: [dates, clock?.label].filter(Boolean).join(" · ") || null,
        windowStart,
        windowEnd,
      };
    }
  }

  return {
    bounds: null,
    window: sameDay.map(fallbackEtaClock).find(Boolean) ?? null,
    windowStart: null,
    windowEnd: null,
  };
}

const kindStatus: Record<string, ShipmentDeliveryStatus> = {
  out_for_delivery: "out_for_delivery",
  delivery_attempt: "delayed",
  delayed: "delayed",
  exception: "exception",
  in_transit: "in_transit",
  carrier_possession: "in_transit",
  label_created: "pending",
  vendor_shipped: "pending",
  unknown: "pending",
};

export function deriveShipmentDeliveryState(
  row: z.infer<typeof stateRow>,
  today = householdLocalDate(),
): ShipmentDeliveryState {
  const eta = resolveDeliveryEstimate(
    row.delivered || row.closed ? null : row.etaDay,
    row.etaCandidates,
  );
  const base = {
    id: row.id,
    shortcode: row.shortcode,
    purchaseId: row.purchaseId,
    trackingNumber: row.trackingNumber,
    lastEventDay: row.lastEventDay,
    etaDay: row.etaDay,
    etaWindow: eta.window,
    etaBounds: eta.bounds,
  };
  if (row.delivered)
    return { ...base, status: "delivered", lifecycle: "closed" };
  if (row.closed) return { ...base, status: null, lifecycle: "closed" };
  const latest = [row.createdDay, row.lastEventDay, row.etaDay]
    .filter((day): day is string => !!day)
    .sort()
    .at(-1);
  const stale =
    !!latest && latest < shiftPlainDate(today, -STALE_SHIPMENT_DAYS);
  return {
    ...base,
    status: kindStatus[row.latestKind ?? "unknown"] ?? "pending",
    lifecycle: stale ? "stale" : "active",
  };
}

/** Aggregate active and delivered parcels; stale and cancelled ones never decide. */
export function deriveEffectiveDeliveryStatus(
  states: readonly Pick<ShipmentDeliveryState, "status" | "lifecycle">[],
): EffectiveDeliveryStatus | null {
  const counted = states.filter(
    (state) => state.status !== null && state.lifecycle !== "stale",
  );
  if (!counted.length) return null;
  const delivered = counted.filter((state) => state.status === "delivered");
  if (delivered.length === counted.length) return "delivered";
  if (delivered.length) return "delivered_partially";
  const open = new Set(counted.map((state) => state.status));
  for (const status of [
    "exception",
    "delayed",
    "out_for_delivery",
    "in_transit",
  ] as const)
    if (open.has(status)) return status;
  return "pending";
}

/** The household day of a `ShipmentObservation o`'s event, or NULL when undated. */
export const shipmentObservationDaySql = sql`CASE WHEN o.event->'time'->>'kind' = ${"instant"} THEN ((o.event->'time'->>'value')::timestamptz AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date
  WHEN o.event->'time'->>'kind' = ${"date"} THEN (o.event->'time'->>'value')::date
  WHEN o.event->'time'->>'kind' = ${"local"} AND nullif(btrim(o.event->'time'->>'timezone'), '') IS NOT NULL AND pg_input_is_valid((o.event->'time'->>'value') || ' ' || btrim(o.event->'time'->>'timezone'), ${"timestamptz"}) THEN (((o.event->'time'->>'value') || ' ' || btrim(o.event->'time'->>'timezone'))::timestamptz AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date
  WHEN o.event->'time'->>'kind' = ${"local"} AND pg_input_is_valid(o.event->'time'->>'value', ${"timestamp"}) THEN (o.event->'time'->>'value')::timestamp::date END`;

const datedDeliveryForecast = sql`e.forecast AND e.kind = ${shipmentEventKind.enum.delivered} AND e.day IS NOT NULL`;
const forecastRecency = sql`e."lastSeenAt" DESC, e."firstSeenAt" DESC, e.id`;

/** All arrival surfaces use the carrier forecast first, then recency. */
export const shipmentObservationEtaDaySql = sql`(array_agg(e.day ORDER BY e.carrier DESC NULLS LAST, ${forecastRecency})
    FILTER (WHERE ${datedDeliveryForecast}))[1]`;

export const shipmentObservationEtaCandidatesSql = sql`coalesce(jsonb_agg(jsonb_build_object(
  'day', e.day::text, 'rawStatus', e."rawStatus", 'timeKind', e."timeKind",
  'timeValue', e."timeValue", 'bounds', e.bounds, 'carrier', coalesce(e.carrier, false)
) ORDER BY ${forecastRecency}) FILTER (WHERE ${datedDeliveryForecast}), '[]'::jsonb)`;

/**
 * Same-day event precedence when one carrier poll records multiple scans on the
 * same day (e.g. "Processing at Facility" + "Loaded on Delivery Vehicle" at the
 * same `lastSeenAt`): higher progression wins over UUID order.
 */
export const shipmentEventKindPrecedenceSql = (kindSql: SQL): SQL => sql`
  CASE ${kindSql}
    WHEN ${shipmentEventKind.enum.delivered} THEN 8
    WHEN ${shipmentEventKind.enum.out_for_delivery} THEN 7
    WHEN ${shipmentEventKind.enum.exception} THEN 6
    WHEN ${shipmentEventKind.enum.delayed} THEN 5
    WHEN ${shipmentEventKind.enum.delivery_attempt} THEN 4
    WHEN ${shipmentEventKind.enum.in_transit} THEN 3
    WHEN ${shipmentEventKind.enum.carrier_possession} THEN 2
    WHEN ${shipmentEventKind.enum.vendor_shipped} THEN 1
    WHEN ${shipmentEventKind.enum.label_created} THEN 0
    ELSE -1
  END`;

/** Shared event-time + progression ordering for non-forecast Shipment observations. */
export const shipmentObservationOrderSql = sql`ORDER BY e.day DESC NULLS LAST, e."isTerminal" DESC, e.clock DESC NULLS LAST, ${shipmentEventKindPrecedenceSql(sql`e.kind`)} DESC, e."lastSeenAt" DESC, e.id`;

/**
 * Shared live `ShipmentObservation` projection with carrier source detection,
 * timezone-aware household day, event clock, and delivered ISO timestamp.
 */
export const shipmentObservationRowsSql = sql`
  SELECT o."shipmentId", o.id, o."firstSeenAt", o."lastSeenAt", o.event->>'kind' AS kind,
    o.event->>'kind' IN (${shipmentEventKind.enum.delivered}, ${shipmentEventKind.enum.cancelled}, ${shipmentEventKind.enum.returned}) AS "isTerminal",
    c.source->>'kind' = ${"carrier_api"} AS carrier,
    o.event->'estimateBounds' AS bounds,
    o.event->>'rawStatus' AS "rawStatus",
    o.event->>'location' AS location,
    o.event->'time'->>'kind' AS "timeKind",
    o.event->'time'->>'value' AS "timeValue",
    o.event->>'timeBasis' = ${shipmentTimeBasis.enum.estimate} AS forecast,
    ${shipmentObservationDaySql} AS day,
    CASE
      WHEN o.event->'time'->>'kind' = ${"instant"} AND pg_input_is_valid(o.event->'time'->>'value', ${"timestamptz"}) THEN (o.event->'time'->>'value')::timestamptz
      WHEN o.event->'time'->>'kind' = ${"local"} AND nullif(btrim(o.event->'time'->>'timezone'), '') IS NOT NULL AND pg_input_is_valid((o.event->'time'->>'value') || ' ' || btrim(o.event->'time'->>'timezone'), ${"timestamptz"}) THEN ((o.event->'time'->>'value') || ' ' || btrim(o.event->'time'->>'timezone'))::timestamptz
      WHEN o.event->'time'->>'kind' = ${"local"} AND pg_input_is_valid(o.event->'time'->>'value', ${"timestamp"}) THEN (o.event->'time'->>'value')::timestamp AT TIME ZONE ${HOUSEHOLD_TIMEZONE}
    END AS clock,
    CASE
      WHEN o.event->>'kind' = ${shipmentEventKind.enum.delivered} AND o.event->'time'->>'kind' = ${"instant"} AND pg_input_is_valid(o.event->'time'->>'value', ${"timestamptz"}) THEN ${isoTimestampSql(sql`(o.event->'time'->>'value')::timestamptz AT TIME ZONE 'UTC'`)}
      WHEN o.event->>'kind' = ${shipmentEventKind.enum.delivered} AND o.event->'time'->>'kind' = ${"local"} AND nullif(btrim(o.event->'time'->>'timezone'), '') IS NOT NULL AND pg_input_is_valid((o.event->'time'->>'value') || ' ' || btrim(o.event->'time'->>'timezone'), ${"timestamptz"}) THEN ${isoTimestampSql(sql`((o.event->'time'->>'value') || ' ' || btrim(o.event->'time'->>'timezone'))::timestamptz AT TIME ZONE 'UTC'`)}
      WHEN o.event->>'kind' = ${shipmentEventKind.enum.delivered} AND o.event->'time'->>'kind' = ${"local"} AND pg_input_is_valid(o.event->'time'->>'value', ${"timestamp"}) THEN ${isoTimestampSql(sql`((o.event->'time'->>'value')::timestamp AT TIME ZONE ${HOUSEHOLD_TIMEZONE}) AT TIME ZONE 'UTC'`)}
    END AS "deliveredIso"
  FROM "ShipmentObservation" o
  LEFT JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
    AND o.event->>'timeBasis' = ${shipmentTimeBasis.enum.estimate}
  WHERE o."supersededById" IS NULL`;

/** Shared predicate for non-terminal incoming Shipments active in Pulse and Overview. */
export const activeShipmentPredicateSql = (alias: string, today: SQL): SQL => {
  const a = sql.identifier(alias);
  const ev = shipmentEventKind.enum;
  return sql`NOT ${a}.terminal
    AND ((${a}.status IN (${ev.vendor_shipped}, ${ev.carrier_possession}, ${ev.in_transit}, ${ev.out_for_delivery}, ${ev.label_created}, ${ev.delivery_attempt}, ${ev.delayed}) AND ${a}."statusDay" >= ${today} - 30)
      OR (${a}.eta IS NOT NULL AND ${a}.eta >= ${today} - 3))`;
};

type CalendarShipmentDateRow = {
  id: string;
  shortcode: string;
  stage: "delivered" | "eta";
  date: string;
  endDate: string;
  status: ShipmentDeliveryStatus;
  etaWindow: string | null;
  etaBounds: ShipmentEstimateBounds | null;
  deliveryReported: boolean;
  reportOnly: boolean;
};

const calendarStateRow = stateRow.extend({
  deliveredDay: z.string().nullable(),
  deliveryNoticeDay: z.string().nullable(),
});

/**
 * Shipments whose delivery date, active forecast, or out-for-delivery report
 * falls inside `[startDate, endInclusive]`.
 */
export async function loadCalendarShipmentDates(
  db: Database | DrizzleTransaction,
  startDate: string,
  endInclusive: string,
  sourceCondition?: SQL,
): Promise<CalendarShipmentDateRow[]> {
  const rows = await getDb(db).execute(
    sql`SELECT "Shipment".id::text AS id, "Shipment".shortcode, "Shipment"."purchaseId"::text AS "purchaseId", "Shipment"."trackingNumber",
      (("Shipment"."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date::text AS "createdDay",
      t."latestKind",
      t."lastEventDay"::text AS "lastEventDay",
      t."deliveredDay"::text AS "deliveredDay",
      t."deliveryNoticeDay"::text AS "deliveryNoticeDay",
      t."etaDay"::text AS "etaDay",
      t."etaCandidates",
      t.delivered,
      t.closed
    FROM "Shipment"
    CROSS JOIN LATERAL (
      SELECT (array_agg(e.kind ORDER BY e.day DESC NULLS LAST,
        ${shipmentEventKindPrecedenceSql(sql`e.kind`)} DESC,
        e."lastSeenAt" DESC, e.id) FILTER (WHERE NOT e.forecast))[1] AS "latestKind",
        max(e.day) FILTER (WHERE NOT e.forecast) AS "lastEventDay",
        max(e.day) FILTER (WHERE NOT e.forecast AND NOT e.notification AND e.kind = ${shipmentEventKind.enum.delivered}) AS "deliveredDay",
        max(e.day) FILTER (WHERE e.notification AND e.kind = ${shipmentEventKind.enum.delivered}) AS "deliveryNoticeDay",
        ${shipmentObservationEtaDaySql} AS "etaDay",
        ${shipmentObservationEtaCandidatesSql} AS "etaCandidates",
        bool_or(NOT e.forecast AND e.kind = ${shipmentEventKind.enum.delivered}) AS delivered,
        bool_or(NOT e.forecast AND e.kind IN (${shipmentEventKind.enum.cancelled}, ${shipmentEventKind.enum.returned})) AS closed
      FROM (
        SELECT o.id, o."firstSeenAt", o."lastSeenAt", o.event->>'kind' AS kind,
          c.source->>'kind' = ${"carrier_api"} AS carrier,
          o.event->'estimateBounds' AS bounds,
          coalesce(o.event->>'timeBasis', '') = ${shipmentTimeBasis.enum.notification_received} AS notification,
          o.event->>'rawStatus' AS "rawStatus",
          o.event->'time'->>'kind' AS "timeKind",
          o.event->'time'->>'value' AS "timeValue",
          coalesce(o.event->>'timeBasis', '') = ${shipmentTimeBasis.enum.estimate} AS forecast,
          ${shipmentObservationDaySql} AS day
        FROM "ShipmentObservation" o
        JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
        WHERE o."shipmentId" = "Shipment".id AND o."supersededById" IS NULL
      ) e
    ) t
    WHERE ${notDeleted("Shipment")}
      AND "Shipment".purpose <> ${shipmentPurpose.enum.return}
      AND EXISTS (
        SELECT 1 FROM "ShipmentObservation" o
        WHERE o."shipmentId" = "Shipment".id
          AND o."supersededById" IS NULL
          AND ${shipmentObservationDaySql} >= ${startDate}::date
          AND coalesce((o.event->'estimateBounds'->>'from')::date, ${shipmentObservationDaySql}) <= ${endInclusive}::date
      )
      ${sourceCondition ? sql`AND (${sourceCondition})` : sql``}`,
    "objects",
  );
  const today = householdLocalDate();
  const out: CalendarShipmentDateRow[] = [];
  for (const row of z.array(calendarStateRow).parse(rows)) {
    const state = deriveShipmentDeliveryState(row, today);
    if (state.status === "delivered") {
      const date = row.deliveredDay ?? row.deliveryNoticeDay;
      if (date && date >= startDate && date <= endInclusive) {
        out.push({
          id: row.id,
          shortcode: row.shortcode,
          stage: "delivered",
          date,
          endDate: date,
          status: "delivered",
          etaWindow: null,
          etaBounds: null,
          deliveryReported: row.deliveredDay === null,
          reportOnly: false,
        });
      }
    } else if (state.status !== null && state.lifecycle === "active") {
      // latestKind and lastEventDay use the same non-forecast observations.
      // A dated notice can report out for delivery without promising an ETA.
      const scanDay = state.lastEventDay;
      const useScan =
        state.status === "out_for_delivery" &&
        scanDay !== null &&
        (state.etaDay === null || state.etaDay < scanDay);
      const endDate = useScan ? scanDay : state.etaDay;
      const date = useScan ? scanDay : (state.etaBounds?.from ?? endDate);
      if (!endDate || endDate < startDate || !date || date > endInclusive)
        continue;
      out.push({
        id: row.id,
        shortcode: row.shortcode,
        stage: "eta",
        date,
        endDate,
        status: state.status,
        etaWindow: useScan ? null : state.etaWindow,
        etaBounds: useScan ? null : state.etaBounds,
        deliveryReported: false,
        reportOnly: useScan,
      });
    }
  }
  return out;
}

/** Delivery state of live Shipments, by Shipment id. */
export async function loadShipmentDeliveryStates(
  db: Database | DrizzleTransaction,
  shipmentIds: readonly string[],
): Promise<Map<string, ShipmentDeliveryState>> {
  const ids = [...new Set(shipmentIds)];
  const out = new Map<string, ShipmentDeliveryState>();
  if (!ids.length) return out;
  const rows = await getDb(db).execute(
    sql`SELECT s.id::text AS id, s.shortcode, s."purchaseId"::text AS "purchaseId", s."trackingNumber",
      ((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date::text AS "createdDay",
      t."latestKind", t."lastEventDay"::text AS "lastEventDay", t."etaDay"::text AS "etaDay", t."etaCandidates", t.delivered, t.closed
    FROM "Shipment" s
    CROSS JOIN LATERAL (
      SELECT (array_agg(e.kind ORDER BY e.day DESC NULLS LAST,
        ${shipmentEventKindPrecedenceSql(sql`e.kind`)} DESC,
        e."lastSeenAt" DESC, e.id) FILTER (WHERE NOT e.forecast))[1] AS "latestKind",
        max(e.day) FILTER (WHERE NOT e.forecast) AS "lastEventDay",
        ${shipmentObservationEtaDaySql} AS "etaDay",
        ${shipmentObservationEtaCandidatesSql} AS "etaCandidates",
        bool_or(NOT e.forecast AND e.kind = ${shipmentEventKind.enum.delivered}) AS delivered,
        bool_or(NOT e.forecast AND e.kind IN (${shipmentEventKind.enum.cancelled}, ${shipmentEventKind.enum.returned})) AS closed
      FROM (
        SELECT o.id, o."firstSeenAt", o."lastSeenAt", o.event->>'kind' AS kind,
          c.source->>'kind' = ${"carrier_api"} AS carrier,
          o.event->'estimateBounds' AS bounds,
          o.event->>'rawStatus' AS "rawStatus",
          o.event->'time'->>'kind' AS "timeKind",
          o.event->'time'->>'value' AS "timeValue",
          coalesce(o.event->>'timeBasis', '') = ${shipmentTimeBasis.enum.estimate} AS forecast,
          ${shipmentObservationDaySql} AS day
        FROM "ShipmentObservation" o
        JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
        WHERE o."shipmentId" = s.id AND o."supersededById" IS NULL
      ) e
    ) t
    WHERE s.id = ANY(${uuidArrayParam(ids)}) AND ${notDeleted("s")}`,
    "objects",
  );
  const today = householdLocalDate();
  for (const row of z.array(stateRow).parse(rows))
    out.set(row.id, deriveShipmentDeliveryState(row, today));
  return out;
}

/** Live Shipments on these Purchases, directly or through a linked ShopOrder's captures. */
async function purchaseShipmentIds(
  db: Database | DrizzleTransaction,
  purchaseIds: readonly string[],
) {
  if (!purchaseIds.length) return [];
  const rows = await getDb(db).execute(
    sql`SELECT s.id::text AS "shipmentId", s."purchaseId"::text AS "purchaseId"
      FROM "Shipment" s
      WHERE s."purchaseId" = ANY(${uuidArrayParam(purchaseIds)}) AND ${notDeleted("s")}
        AND s.purpose <> ${shipmentPurpose.enum.return}
      UNION
      SELECT o."shipmentId"::text, so."linkedPurchaseId"::text
      FROM "ShopOrder" so
      JOIN "ShipmentSourceCapture" c ON c."shopOrderId" = so.id
      JOIN "ShipmentObservation" o ON o."sourceCaptureId" = c.id AND o."supersededById" IS NULL
      JOIN "Shipment" s ON s.id = o."shipmentId" AND ${notDeleted("s")}
        AND s.purpose <> ${shipmentPurpose.enum.return}
      WHERE so."linkedPurchaseId" = ANY(${uuidArrayParam(purchaseIds)}) AND ${notDeleted("so")}`,
    "objects",
  );
  return z
    .array(z.object({ shipmentId: z.string(), purchaseId: z.string() }))
    .parse(rows);
}

/** `effectiveDeliveryStatus` per Purchase id from its linked Shipments. */
export async function loadPurchaseEffectiveDeliveryStatuses(
  db: Database | DrizzleTransaction,
  purchaseIds: readonly string[],
): Promise<Map<string, EffectiveDeliveryStatus | null>> {
  const links = await purchaseShipmentIds(db, [...new Set(purchaseIds)]);
  const states = await loadShipmentDeliveryStates(
    db,
    links.map((link) => link.shipmentId),
  );
  const out = new Map<string, EffectiveDeliveryStatus | null>();
  for (const purchaseId of purchaseIds)
    out.set(
      purchaseId,
      deriveEffectiveDeliveryStatus(
        links
          .filter((link) => link.purchaseId === purchaseId)
          .flatMap((link) => states.get(link.shipmentId) ?? []),
      ),
    );
  return out;
}

/** `effectiveDeliveryStatus` per ShopOrder id from its own and its Purchase's Shipments. */
export async function loadShopOrderEffectiveDeliveryStatuses(
  db: Database | DrizzleTransaction,
  shopOrderIds: readonly string[],
): Promise<Map<string, EffectiveDeliveryStatus | null>> {
  const out = new Map<string, EffectiveDeliveryStatus | null>();
  if (!shopOrderIds.length) return out;
  const rows = z
    .array(
      z.object({
        shopOrderId: z.string(),
        shipmentId: z.string(),
      }),
    )
    .parse(
      await getDb(db).execute(
        sql`SELECT DISTINCT so.id::text AS "shopOrderId", o."shipmentId"::text AS "shipmentId"
          FROM "ShopOrder" so
          JOIN "ShipmentSourceCapture" c ON c."shopOrderId" = so.id
          JOIN "ShipmentObservation" o ON o."sourceCaptureId" = c.id AND o."supersededById" IS NULL
          JOIN "Shipment" s ON s.id = o."shipmentId" AND ${notDeleted("s")}
            AND s.purpose <> ${shipmentPurpose.enum.return}
          WHERE so.id = ANY(${uuidArrayParam([...shopOrderIds])}) AND ${notDeleted("so")}
          UNION
          SELECT so.id::text, s.id::text
          FROM "ShopOrder" so
          JOIN "Shipment" s ON s."purchaseId" = so."linkedPurchaseId" AND ${notDeleted("s")}
            AND s.purpose <> ${shipmentPurpose.enum.return}
          WHERE so.id = ANY(${uuidArrayParam([...shopOrderIds])}) AND ${notDeleted("so")}`,
        "objects",
      ),
    );
  const states = await loadShipmentDeliveryStates(
    db,
    rows.map((row) => row.shipmentId),
  );
  for (const id of shopOrderIds)
    out.set(
      id,
      deriveEffectiveDeliveryStatus(
        rows
          .filter((row) => row.shopOrderId === id)
          .flatMap((row) => states.get(row.shipmentId) ?? []),
      ),
    );
  return out;
}

type OrderShipmentMatch = OrderShipmentMatchPort<ShipmentDeliveryState>;

const normalizedName = (value: string) =>
  value
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Shop states saying part of the order has not shipped or arrived yet. */
const PARTIAL_ORDER_STATUSES = new Set([
  "partially_fulfilled",
  "delivered_partially",
  "partially_delivered",
]);

/**
 * Decide which open Shipment an order-level message updates. Item names in the
 * message pick one box; otherwise the sole open box is only safe when nothing
 * else on the order is still waiting to ship, so Box 2's delivery notice never
 * marks Box 1 delivered.
 */
export function chooseOrderShipment(input: {
  open: readonly ShipmentDeliveryState[];
  /** Open Shipment ids whose ShipmentItem names appear in the message. */
  named: ReadonlySet<string>;
  /** The order still has unshipped items (partial Shop state or uncovered lines). */
  unshippedRemain: boolean;
}): OrderShipmentMatch {
  const { open } = input;
  if (!open.length) return { kind: "none" };
  const named = open.filter((state) => input.named.has(state.id));
  if (named.length === 1)
    return { kind: "unique", shipment: named[0]!, basis: "items" };
  const candidates = open.map((state) => state.shortcode).sort();
  if (open.length > 1)
    return { kind: "ambiguous", candidates, reason: "several_open" };
  if (input.unshippedRemain)
    return { kind: "ambiguous", candidates, reason: "partial_order" };
  return { kind: "unique", shipment: open[0]!, basis: "sole_open" };
}

/** The three order identities an order-level message can reach a Shipment through. */
type OrderShipmentTargetsInput = {
  /** Required for the ShopOrder order-key and sibling-Email hops. */
  ledgerPartyId?: string | null;
  /** Hop a: Shipments on matched Purchases (and their linked ShopOrders). */
  purchaseIds?: readonly string[];
  /** Hop b: ShopOrders' captures and linked Purchases, linked or not. */
  shopOrderIds?: readonly string[];
  /** Normalized order numbers; reach ShopOrders and sibling Emails (hop c). */
  orderKeys?: readonly string[];
  /** The sender's Vendor; a sibling or ShopOrder of another Vendor is skipped. */
  vendorId?: string | null;
  /** The message itself, never its own sibling. */
  excludeEmailId?: string | null;
  text?: string | null;
};

/**
 * Live, non-return Shipments an order reaches through (a) matched Purchases,
 * (b) matched ShopOrders' source captures, linked Purchase or not, and (c)
 * sibling Emails printing the same order number whose captures recorded a
 * Shipment. Hop c covers email-sourced Shop orders: the ShopOrder never stores
 * the retailer's number, but the earlier shipping Email on that order did.
 */
export async function orderShipmentIdsBatch(
  db: Database | DrizzleTransaction,
  entries: ReadonlyArray<{ key: string; input: OrderShipmentTargetsInput }>,
): Promise<Map<string, { shipmentIds: string[]; shopOrderIds: string[] }>> {
  const results = new Map<
    string,
    { shipmentIds: string[]; shopOrderIds: string[] }
  >();
  if (!entries.length) return results;

  const normalized = entries.map(({ key, input }) => ({
    key,
    purchaseIds: [...new Set(input.purchaseIds ?? [])],
    keys: [...new Set((input.orderKeys ?? []).filter(Boolean))],
    party: input.ledgerPartyId ?? null,
    vendorId: input.vendorId ?? null,
    excludeEmailId: input.excludeEmailId ?? null,
    shopOrderIds: new Set(input.shopOrderIds ?? []),
  }));

  const shopLookups = normalized.filter(
    (entry) => entry.party && (entry.keys.length || entry.purchaseIds.length),
  );
  if (shopLookups.length) {
    const shopPayload = shopLookups.map((entry) => ({
      key: entry.key,
      party: entry.party,
      vendorId: entry.vendorId,
      keys: entry.keys,
      purchaseIds: entry.purchaseIds,
    }));
    const allParties = [
      ...new Set(
        shopLookups.flatMap((entry) => (entry.party ? [entry.party] : [])),
      ),
    ];
    const matched = z
      .array(z.object({ key: z.string(), id: z.string() }))
      .parse(
        await getDb(db).execute(
          sql`WITH req AS MATERIALIZED (
              SELECT
                r.key,
                r.party,
                r."vendorId",
                ARRAY(SELECT jsonb_array_elements_text(r.keys)) AS keys,
                ARRAY(SELECT (jsonb_array_elements_text(r."purchaseIds"))::uuid) AS "purchaseIds"
              FROM jsonb_to_recordset(${JSON.stringify(shopPayload)}::jsonb)
                AS r(key text, party uuid, "vendorId" uuid, keys jsonb, "purchaseIds" jsonb)
            )
            SELECT DISTINCT r.key, so.id::text AS id
            FROM req r
            JOIN "ShopOrder" so
              ON so."ledgerPartyId" = r.party
              AND ${notDeleted("so")}
              AND (r."vendorId" IS NULL OR so."vendorId" IS NULL OR so."vendorId" = r."vendorId")
              AND (
                upper(ltrim(so."displayName", '#')) = ANY(r.keys)
                OR upper(so."shopifyOrderId") = ANY(r.keys)
                OR so."linkedPurchaseId" = ANY(r."purchaseIds")
              )
            WHERE so."ledgerPartyId" = ANY(${uuidArrayParam(allParties)})`,
          "objects",
        ),
      );
    const byKey = new Map(normalized.map((entry) => [entry.key, entry]));
    for (const row of matched) {
      byKey.get(row.key)?.shopOrderIds.add(row.id);
    }
  }

  const shipmentLookups = normalized.filter(
    (entry) =>
      entry.purchaseIds.length ||
      entry.shopOrderIds.size ||
      (entry.party && entry.keys.length),
  );
  for (const entry of normalized) {
    results.set(entry.key, {
      shipmentIds: [],
      shopOrderIds: [...entry.shopOrderIds],
    });
  }
  if (!shipmentLookups.length) return results;

  const shipmentPayload = shipmentLookups.map((entry) => ({
    key: entry.key,
    party: entry.party,
    vendorId: entry.vendorId,
    excludeEmailId: entry.excludeEmailId,
    keys: entry.keys,
    purchaseIds: entry.purchaseIds,
    shopOrderIds: [...entry.shopOrderIds],
  }));
  const allPurchaseIds = [
    ...new Set(shipmentLookups.flatMap((entry) => entry.purchaseIds)),
  ];
  const allShopOrderIds = [
    ...new Set(shipmentLookups.flatMap((entry) => [...entry.shopOrderIds])),
  ];
  const allEmailParties = [
    ...new Set(
      shipmentLookups.flatMap((entry) =>
        entry.party && entry.keys.length ? [entry.party] : [],
      ),
    ),
  ];
  const allOrderKeys = [
    ...new Set(
      shipmentLookups.flatMap((entry) =>
        entry.party && entry.keys.length ? entry.keys : [],
      ),
    ),
  ];

  const live = sql`JOIN "Shipment" s ON s.id = o."shipmentId" AND ${notDeleted("s")}
        AND s.purpose <> ${shipmentPurpose.enum.return}`;

  const rows = z
    .array(z.object({ key: z.string(), shipmentId: z.string() }))
    .parse(
      await getDb(db).execute(
        sql`WITH req AS MATERIALIZED (
          SELECT
            r.key,
            r.party,
            r."vendorId",
            r."excludeEmailId",
            ARRAY(SELECT jsonb_array_elements_text(r.keys)) AS keys,
            ARRAY(SELECT (jsonb_array_elements_text(r."purchaseIds"))::uuid) AS "purchaseIds",
            ARRAY(SELECT (jsonb_array_elements_text(r."shopOrderIds"))::uuid) AS "shopOrderIds"
          FROM jsonb_to_recordset(${JSON.stringify(shipmentPayload)}::jsonb)
            AS r(key text, party uuid, "vendorId" uuid, "excludeEmailId" uuid, keys jsonb, "purchaseIds" jsonb, "shopOrderIds" jsonb)
        )
        SELECT r.key, s.id::text AS "shipmentId"
        FROM req r
        JOIN "Shipment" s
          ON s."purchaseId" = ANY(r."purchaseIds")
          AND ${notDeleted("s")}
          AND s.purpose <> ${shipmentPurpose.enum.return}
        WHERE s."purchaseId" = ANY(${uuidArrayParam(allPurchaseIds)})
        UNION
        SELECT r.key, s.id::text AS "shipmentId"
        FROM req r
        JOIN "ShopOrder" so ON so.id = ANY(r."shopOrderIds")
        JOIN "Shipment" s
          ON s."purchaseId" = so."linkedPurchaseId"
          AND ${notDeleted("s")}
          AND s.purpose <> ${shipmentPurpose.enum.return}
        WHERE so.id = ANY(${uuidArrayParam(allShopOrderIds)})
        UNION
        SELECT r.key, o."shipmentId"::text AS "shipmentId"
        FROM req r
        JOIN "ShipmentSourceCapture" c ON c."shopOrderId" = ANY(r."shopOrderIds")
        JOIN "ShipmentObservation" o ON o."sourceCaptureId" = c.id AND o."supersededById" IS NULL
        ${live}
        WHERE c."shopOrderId" = ANY(${uuidArrayParam(allShopOrderIds)})
        UNION
        SELECT r.key, o."shipmentId"::text AS "shipmentId"
        FROM req r
        JOIN "Email" e
          ON r.party IS NOT NULL
          AND e."ledgerPartyId" = r.party
          AND ${notDeleted("e")}
          AND e."mailKeysChecksum" = e.checksum
          AND jsonb_typeof(e."orderKeys") = 'array'
          AND e."orderKeys" ?| r.keys
          AND (r."excludeEmailId" IS NULL OR e.id <> r."excludeEmailId")
        JOIN "ShipmentSourceCapture" c ON c."emailId" = e.id
        JOIN "ShipmentObservation" o ON o."sourceCaptureId" = c.id AND o."supersededById" IS NULL
        ${live}
        LEFT JOIN "OrderMail" om ON om.id = e."orderMailId"
        WHERE e."ledgerPartyId" = ANY(${uuidArrayParam(allEmailParties)})
          AND e."orderKeys" ?| ${textArrayParam(allOrderKeys)}
          AND (r."vendorId" IS NULL OR om."vendorId" IS NULL OR om."vendorId" = r."vendorId")`,
        "objects",
      ),
    );
  for (const row of rows) {
    results.get(row.key)?.shipmentIds.push(row.shipmentId);
  }
  return results;
}

export async function orderShipmentIds(
  db: Database | DrizzleTransaction,
  input: OrderShipmentTargetsInput,
): Promise<{ shipmentIds: string[]; shopOrderIds: string[] }> {
  const results = await orderShipmentIdsBatch(db, [{ key: "single", input }]);
  return results.get("single") ?? { shipmentIds: [], shopOrderIds: [] };
}

/** True when the order visibly still has items that have not shipped. */
async function orderHasUnshippedItems(
  db: Database | DrizzleTransaction,
  input: {
    purchaseIds: readonly string[];
    shopOrderIds: readonly string[];
    shipmentIds: readonly string[];
  },
) {
  const [row] = z
    .array(z.object({ partial: z.boolean(), uncovered: z.boolean() }))
    .parse(
      await getDb(db).execute(
        sql`SELECT
          EXISTS (
            SELECT 1 FROM "ShopOrder" so
            WHERE so.id = ANY(${uuidArrayParam([...input.shopOrderIds])}) AND ${notDeleted("so")}
              AND (lower(coalesce(so."deliveryStatus", '')) = ANY(${textArrayParam([...PARTIAL_ORDER_STATUSES])})
                OR lower(coalesce(so.status, '')) = ANY(${textArrayParam([...PARTIAL_ORDER_STATUSES])}))
          ) AS partial,
          -- Lines can only be judged when the order's boxes list their items.
          EXISTS (
            SELECT 1 FROM "ShipmentItem" si WHERE si."shipmentId" = ANY(${uuidArrayParam([...input.shipmentIds])})
          ) AND EXISTS (
            SELECT 1 FROM "Expense" x
            WHERE x."purchaseId" = ANY(${uuidArrayParam([...input.purchaseIds])}) AND ${notDeleted("x")}
              AND x."productId" IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM "ShipmentItem" si
                WHERE si."shipmentId" = ANY(${uuidArrayParam([...input.shipmentIds])})
                  AND (
                    si."expenseId" = x.id
                    OR (si."expenseId" IS NULL AND si."productId" = x."productId"
                      AND NOT EXISTS (
                        SELECT 1 FROM "Expense" sibling
                        WHERE sibling."purchaseId" = ANY(${uuidArrayParam([...input.purchaseIds])})
                          AND ${notDeleted("sibling")}
                          AND sibling.id <> x.id AND sibling."productId" = x."productId"
                      )
                    )
                  )
              )
          ) AS uncovered`,
        "objects",
      ),
    );
  return Boolean(row?.partial || row?.uncovered);
}

export async function resolveOrderShipmentTargetsFromStates(
  db: Database | DrizzleTransaction,
  input: OrderShipmentTargetsInput,
  reached: { shipmentIds: string[]; shopOrderIds: string[] },
  states: ReadonlyMap<string, ShipmentDeliveryState>,
): Promise<OrderShipmentMatch> {
  const stateFor = (id: string) =>
    states.get(id) ?? states.get(id.toLowerCase());
  const open = reached.shipmentIds.flatMap((id) => {
    const state = stateFor(id);
    return state?.lifecycle === "active" ? [state] : [];
  });
  if (!open.length) return { kind: "none" };
  const text = input.text ? ` ${normalizedName(input.text)} ` : "";
  const named = new Set<string>();
  if (text.trim()) {
    const items = z
      .array(z.object({ shipmentId: z.string(), name: z.string() }))
      .parse(
        await getDb(db).execute(
          sql`SELECT si."shipmentId"::text AS "shipmentId", coalesce(nullif(btrim(p.name), ''), nullif(btrim(e.name), '')) AS name
            FROM "ShipmentItem" si
            JOIN "Product" p ON p.id = si."productId"
            LEFT JOIN "Expense" e ON e.id = si."expenseId"
            WHERE si."shipmentId" = ANY(${uuidArrayParam(open.map((state) => state.id))})
              AND coalesce(nullif(btrim(p.name), ''), nullif(btrim(e.name), '')) IS NOT NULL`,
          "objects",
        ),
      );
    for (const item of items) {
      const name = normalizedName(item.name);
      if (name.length >= 4 && text.includes(` ${name} `))
        named.add(item.shipmentId);
    }
  }
  const unshippedRemain =
    open.length === 1 && named.size === 0
      ? await orderHasUnshippedItems(db, {
          purchaseIds: [
            ...new Set([
              ...(input.purchaseIds ?? []),
              ...reached.shipmentIds.flatMap((id) => {
                const purchaseId = stateFor(id)?.purchaseId;
                return purchaseId ? [purchaseId] : [];
              }),
            ]),
          ],
          shopOrderIds: reached.shopOrderIds,
          shipmentIds: reached.shipmentIds,
        })
      : false;
  return chooseOrderShipment({ open, named, unshippedRemain });
}

/**
 * The one open Shipment an order-level message (no reprinted tracking number)
 * can update, reached through any of the order's three identities
 * (`orderShipmentIds`). Item names in the text pick a box; the sole open box is
 * chosen only when the order has nothing else left to ship. Anything else is
 * ambiguous and must not be guessed.
 */
export async function resolveOrderShipmentTargets(
  db: Database | DrizzleTransaction,
  input: OrderShipmentTargetsInput,
): Promise<OrderShipmentMatch> {
  const reached = await orderShipmentIds(db, input);
  const states = await loadShipmentDeliveryStates(db, reached.shipmentIds);
  return resolveOrderShipmentTargetsFromStates(db, input, reached, states);
}
