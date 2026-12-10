import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { purchase, shipment, vendor } from "~/server/db/schema";
import { carrierFamilyName } from "~/server/domains/shipment/repo/carrier-recognition";

const ACTIVE_WINDOW_DAYS = 60;

/**
 * Active, undelivered incoming Shipments a trackingless carrier text could
 * mean: the same order number, or a Purchase from the named seller, carried
 * by the named carrier family when both sides name one.
 */
export async function trackinglessShipmentCandidates(
  db: Database,
  input: {
    carrierName: string | null;
    vendorName: string | null;
    orderId: string | null;
  },
  now = new Date(),
): Promise<string[]> {
  if (!input.vendorName && !input.orderId) return [];
  const carrier = alias(vendor, "carrier");
  const seller = alias(vendor, "seller");
  const event = shipmentEventKind.enum;
  const since = new Date(now.getTime() - ACTIVE_WINDOW_DAYS * 86_400_000);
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
        gt(shipment.createdAt, since),
        sql`NOT EXISTS (
          SELECT 1 FROM "ShipmentObservation" o
          WHERE o."shipmentId" = ${shipment.id} AND o."supersededById" IS NULL
            AND o.event->>'kind' IN (${event.delivered}, ${event.returned}, ${event.cancelled})
            AND coalesce(o.event->>'timeBasis', '') <> ${shipmentTimeBasis.enum.estimate}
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
