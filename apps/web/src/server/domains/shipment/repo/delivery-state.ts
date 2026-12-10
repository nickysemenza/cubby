import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { HOUSEHOLD_TIMEZONE } from "@cubby/shared/client-constants";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";

/**
 * One Shipment's delivery progress derived from its current observations.
 * `null` means the parcel was cancelled or returned and no longer counts.
 */
const shipmentDeliveryStatus = z.enum([
  "delivered",
  "out_for_delivery",
  "in_transit",
  "delayed",
  "exception",
  "pending",
]);
type ShipmentDeliveryStatus = z.infer<typeof shipmentDeliveryStatus>;

/**
 * An order's delivery progress across its Shipments. Shop's raw
 * `ShopOrder.deliveryStatus` stays the upstream snapshot; this is Cubby's
 * cross-source projection.
 */
const effectiveDeliveryStatus = z.enum([
  "delivered",
  "delivered_partially",
  "out_for_delivery",
  "in_transit",
  "delayed",
  "exception",
  "pending",
]);
export type EffectiveDeliveryStatus = z.infer<typeof effectiveDeliveryStatus>;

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
};

const stateRow = z.object({
  id: z.string(),
  shortcode: z.string(),
  purchaseId: z.string().nullable(),
  trackingNumber: z.string().nullable(),
  createdDay: z.string(),
  latestKind: z.string().nullable(),
  lastEventDay: z.string().nullable(),
  etaDay: z.string().nullable(),
  delivered: z.boolean().nullable(),
  closed: z.boolean().nullable(),
});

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
  const base = {
    id: row.id,
    shortcode: row.shortcode,
    purchaseId: row.purchaseId,
    trackingNumber: row.trackingNumber,
    lastEventDay: row.lastEventDay,
    etaDay: row.etaDay,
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

const eventDay = sql`CASE WHEN o.event->'time'->>'kind' = ${"instant"} THEN ((o.event->'time'->>'value')::timestamptz AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date
  WHEN o.event->'time'->>'kind' = ${"date"} THEN (o.event->'time'->>'value')::date
  WHEN o.event->'time'->>'kind' = ${"local"} AND pg_input_is_valid(o.event->'time'->>'value', ${"timestamp"}) THEN (o.event->'time'->>'value')::timestamp::date END`;

export type CalendarShipmentDateRow = {
  id: string;
  shortcode: string;
  stage: "delivered" | "eta";
  date: string;
  status: ShipmentDeliveryStatus;
};

const calendarStateRow = stateRow.extend({
  deliveredDay: z.string().nullable(),
});

/**
 * Shipments whose delivery date (when delivered) or active forecast ETA
 * (when still in transit) falls inside `[startDate, endInclusive]`.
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
      t."etaDay"::text AS "etaDay",
      t.delivered,
      t.closed
    FROM "Shipment"
    CROSS JOIN LATERAL (
      SELECT (array_agg(e.kind ORDER BY e.day DESC NULLS LAST,
        CASE e.kind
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
        END DESC,
        e."lastSeenAt" DESC, e.id) FILTER (WHERE NOT e.forecast))[1] AS "latestKind",
        max(e.day) FILTER (WHERE NOT e.forecast) AS "lastEventDay",
        max(e.day) FILTER (WHERE NOT e.forecast AND e.kind = ${shipmentEventKind.enum.delivered}) AS "deliveredDay",
        (array_agg(e.day ORDER BY e."lastSeenAt" DESC, e.id) FILTER (WHERE e.forecast AND e.kind = ${shipmentEventKind.enum.delivered} AND e.day IS NOT NULL))[1] AS "etaDay",
        bool_or(NOT e.forecast AND e.kind = ${shipmentEventKind.enum.delivered}) AS delivered,
        bool_or(NOT e.forecast AND e.kind IN (${shipmentEventKind.enum.cancelled}, ${shipmentEventKind.enum.returned})) AS closed
      FROM (
        SELECT o.id, o."lastSeenAt", o.event->>'kind' AS kind,
          coalesce(o.event->>'timeBasis', '') = ${shipmentTimeBasis.enum.estimate} AS forecast,
          ${eventDay} AS day
        FROM "ShipmentObservation" o
        WHERE o."shipmentId" = "Shipment".id AND o."supersededById" IS NULL
      ) e
    ) t
    WHERE ${notDeleted("Shipment")}
      AND "Shipment".purpose <> ${shipmentPurpose.enum.return}
      AND EXISTS (
        SELECT 1 FROM "ShipmentObservation" o
        WHERE o."shipmentId" = "Shipment".id
          AND o."supersededById" IS NULL
          AND ${eventDay} BETWEEN ${startDate}::date AND ${endInclusive}::date
      )
      ${sourceCondition ? sql`AND (${sourceCondition})` : sql``}`,
    "objects",
  );
  const today = householdLocalDate();
  const out: CalendarShipmentDateRow[] = [];
  for (const row of z.array(calendarStateRow).parse(rows)) {
    const state = deriveShipmentDeliveryState(row, today);
    if (state.status === "delivered") {
      const date = row.deliveredDay ?? state.lastEventDay;
      if (date && date >= startDate && date <= endInclusive) {
        out.push({
          id: row.id,
          shortcode: row.shortcode,
          stage: "delivered",
          date,
          status: "delivered",
        });
      }
    } else if (
      state.status !== null &&
      state.lifecycle === "active" &&
      state.etaDay &&
      state.etaDay >= startDate &&
      state.etaDay <= endInclusive
    ) {
      out.push({
        id: row.id,
        shortcode: row.shortcode,
        stage: "eta",
        date: state.etaDay,
        status: state.status,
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
      t."latestKind", t."lastEventDay"::text AS "lastEventDay", t."etaDay"::text AS "etaDay", t.delivered, t.closed
    FROM "Shipment" s
    CROSS JOIN LATERAL (
      SELECT (array_agg(e.kind ORDER BY e.day DESC NULLS LAST,
        CASE e.kind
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
        END DESC,
        e."lastSeenAt" DESC, e.id) FILTER (WHERE NOT e.forecast))[1] AS "latestKind",
        max(e.day) FILTER (WHERE NOT e.forecast) AS "lastEventDay",
        (array_agg(e.day ORDER BY e."lastSeenAt" DESC, e.id) FILTER (WHERE e.forecast AND e.kind = ${shipmentEventKind.enum.delivered} AND e.day IS NOT NULL))[1] AS "etaDay",
        bool_or(NOT e.forecast AND e.kind = ${shipmentEventKind.enum.delivered}) AS delivered,
        bool_or(NOT e.forecast AND e.kind IN (${shipmentEventKind.enum.cancelled}, ${shipmentEventKind.enum.returned})) AS closed
      FROM (
        SELECT o.id, o."lastSeenAt", o.event->>'kind' AS kind,
          coalesce(o.event->>'timeBasis', '') = ${shipmentTimeBasis.enum.estimate} AS forecast,
          ${eventDay} AS day
        FROM "ShipmentObservation" o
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
      SELECT DISTINCT o."shipmentId"::text, so."linkedPurchaseId"::text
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
        [
          ...new Set(
            links
              .filter((link) => link.purchaseId === purchaseId)
              .map((link) => link.shipmentId),
          ),
        ].flatMap((id) => states.get(id) ?? []),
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
          WHERE so.id = ANY(${uuidArrayParam([...shopOrderIds])})
          UNION
          SELECT so.id::text, s.id::text
          FROM "ShopOrder" so
          JOIN "Shipment" s ON s."purchaseId" = so."linkedPurchaseId" AND ${notDeleted("s")}
            AND s.purpose <> ${shipmentPurpose.enum.return}
          WHERE so.id = ANY(${uuidArrayParam([...shopOrderIds])})`,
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

export type OrderShipmentMatch =
  | {
      kind: "unique";
      shipment: ShipmentDeliveryState;
      basis: "sole_open" | "items";
    }
  | { kind: "ambiguous"; candidates: string[] }
  | { kind: "none" };

const normalizedName = (value: string) =>
  value
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * The one open Shipment an order-level message (no reprinted tracking number)
 * can update: the sole active, undelivered Shipment on these Purchases, or the
 * only one whose ShipmentItem names appear in the message text. Anything else
 * is ambiguous and must not be guessed.
 */
export async function resolveOrderShipmentMatch(
  db: Database | DrizzleTransaction,
  input: { purchaseIds: readonly string[]; text?: string | null },
): Promise<OrderShipmentMatch> {
  const links = await purchaseShipmentIds(db, [...new Set(input.purchaseIds)]);
  const states = await loadShipmentDeliveryStates(
    db,
    links.map((link) => link.shipmentId),
  );
  const open = [...states.values()].filter(
    (state) => state.lifecycle === "active",
  );
  if (!open.length) return { kind: "none" };
  if (open.length === 1)
    return { kind: "unique", shipment: open[0]!, basis: "sole_open" };
  const text = input.text ? ` ${normalizedName(input.text)} ` : "";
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
    const named = new Set(
      items
        .filter((item) => {
          const name = normalizedName(item.name);
          return name.length >= 4 && text.includes(` ${name} `);
        })
        .map((item) => item.shipmentId),
    );
    if (named.size === 1) {
      const shipment = states.get([...named][0]!);
      if (shipment) return { kind: "unique", shipment, basis: "items" };
    }
  }
  return {
    kind: "ambiguous",
    candidates: open.map((state) => state.shortcode).sort(),
  };
}
