import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  HOUSEHOLD_TIMEZONE,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { purchase, shipment, vendor } from "~/server/db/schema";
import { carrierFamilyName } from "~/server/domains/shipment/repo/carrier-recognition";

const ACTIVE_WINDOW_DAYS = 60;
/** A Shipment whose first evidence lands this long after a text can still be the one it announced. */
const LATE_EVIDENCE_DAYS = 14;

/**
 * Incoming Shipments a trackingless carrier text could mean, as they stood
 * when the phone received it (`asOf`): first evidenced around then (its
 * record time when it has no dated evidence), not already
 * finished before that day, with the same order number or a Purchase from the
 * named seller, carried by the named carrier family when both sides name one.
 * Judging by the text's own time keeps a replayed old text from missing a
 * Shipment delivered since, or matching one recorded long after.
 */
export async function trackinglessShipmentCandidates(
  db: Database,
  input: {
    carrierName: string | null;
    vendorName: string | null;
    orderId: string | null;
  },
  asOf: Date,
): Promise<string[]> {
  if (!input.vendorName && !input.orderId) return [];
  const carrier = alias(vendor, "carrier");
  const seller = alias(vendor, "seller");
  const event = shipmentEventKind.enum;
  const day = householdLocalDate(asOf);
  const since = shiftPlainDate(day, -ACTIVE_WINDOW_DAYS);
  const until = shiftPlainDate(day, LATE_EVIDENCE_DAYS);
  const vendorName = input.vendorName?.trim().toLowerCase() ?? null;
  const rows = await getDb(db)
    .select({
      shortcode: shipment.shortcode,
      carrier: carrier.name,
    })
    .from(shipment)
    .leftJoin(carrier, eq(carrier.id, shipment.carrierId))
    .leftJoin(
      purchase,
      and(eq(purchase.id, shipment.purchaseId), isNull(purchase.deletedAt)),
    )
    .leftJoin(seller, eq(seller.id, purchase.vendorId))
    .where(
      and(
        isNull(shipment.deletedAt),
        inArray(shipment.purpose, ["incoming", "unknown"]),
        sql`coalesce(
          (SELECT w.first_day FROM shipment_identity_window(${shipment.id}) w),
          (${shipment.createdAt} AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date
        ) BETWEEN ${since}::date AND ${until}::date`,
        sql`NOT EXISTS (
          SELECT 1 FROM "ShipmentObservation" o
          WHERE o."shipmentId" = ${shipment.id} AND o."supersededById" IS NULL
            AND o.event->>'kind' IN (${event.delivered}, ${event.returned}, ${event.cancelled})
            AND coalesce(o.event->>'timeBasis', '') <> ${shipmentTimeBasis.enum.estimate}
            AND coalesce(shipment_event_day(o.event), (o."firstSeenAt" AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date) < ${day}::date
        )`,
        or(
          input.orderId ? eq(shipment.orderId, input.orderId) : undefined,
          vendorName
            ? or(
                sql`lower(btrim(${seller.name})) = ${vendorName}`,
                sql`${vendorName} = ANY (SELECT lower(btrim(a)) FROM unnest(${seller.aliases}) a)`,
              )
            : undefined,
        ),
      ),
    )
    .limit(20);
  const family = input.carrierName
    ? carrierFamilyName(input.carrierName)
    : null;
  return [
    ...new Set(
      rows
        .filter(
          (row) =>
            !family ||
            !row.carrier ||
            carrierFamilyName(row.carrier) === family,
        )
        .map((row) => row.shortcode),
    ),
  ];
}
