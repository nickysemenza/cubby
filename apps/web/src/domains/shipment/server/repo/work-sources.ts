import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";

import { productHasDisplayableImageSql } from "~/domains/image/server/repo/image-displayability";
import { householdDaysAgo } from "~/lib/household-date";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
import {
  product,
  shipment,
  shipmentItem,
  shipmentObservation,
} from "~/server/db/schema";
import { sqlEnumList } from "~/server/db/sql-enum";
import { recordWorkSource } from "~/server/generic/work-queue/repo/record-source";

import {
  recentIncoming,
  shipmentDay,
  unlinkedShipmentOrder,
} from "./recent-orders";

const closedEvents = [
  shipmentEventKind.enum.delivered,
  shipmentEventKind.enum.cancelled,
  shipmentEventKind.enum.returned,
] as const;

export const shipmentCarrierWorkSource = recordWorkSource({
  id: "shipment-missing-carrier",
  entity: "shipment",
  family: "research",
  executor: "human",
  inputLabel: "Active shipments with unknown carrier",
  reason:
    "Verify the carrier against the existing tracking evidence so the parcel can be tracked.",
  read: ({ visiblePurchase }) => ({
    from: shipment,
    eligible: and(
      notDeleted(shipment),
      visiblePurchase?.includes(sql`${shipment.purchaseId}`),
      eq(shipment.purpose, shipmentPurpose.enum.incoming),
      isNotNull(shipment.trackingNumber),
      isNull(shipment.carrierId),
      sql`${householdDaySql(sql`${shipment.createdAt}`)} >= ${householdDaysAgo(30)}::date`,
      sql`NOT EXISTS (
        SELECT 1 FROM ${shipmentObservation}
        WHERE ${shipmentObservation.shipmentId} = ${shipment.id}
          AND ${shipmentObservation.supersededById} IS NULL
          AND (${shipmentObservation.event}->>'timeBasis') IS DISTINCT FROM ${shipmentTimeBasis.enum.estimate}
          AND (${shipmentObservation.event}->>'kind') IN (${sqlEnumList(shipmentEventKind, closedEvents)})
      )`,
    ),
    columns: {
      id: sql`${shipment.shortcode}`,
      name: sql`${shipment.name}`,
      shared: true,
    },
  }),
});

// Group only for the inbox. Each parcel must still explain its own gap
// when opened directly. A carrier and number are a hint, never a join.
export const shipmentOrderWorkSource = recordWorkSource({
  id: "shipment-order-gap",
  entity: "shipment",
  family: "research",
  executor: "external",
  inputLabel: "Recent shipments missing a purchase",
  reason: "Check the order receipt, then match its items and product photos.",
  read: () => ({
    from: sql`(SELECT ${shipment.shortcode} as code, ${shipment.name} as label, ${shipmentDay} as day,
       min(${shipment.shortcode}) over (partition by coalesce(${shipment.carrierId},${shipment.id}),${shipment.orderId}) as first_code
      FROM ${shipment} WHERE ${unlinkedShipmentOrder()}) recent`,
    eligible: undefined,
    columns: {
      key: sql`'shipment-order-gap:' || recent.first_code || ':' || recent.code`,
      id: sql`recent.code`,
      name: sql`recent.label`,
      date: sql`recent.day`,
      shared: true,
    },
  }),
});

// Only actual parcel items qualify. A purchase-wide fallback cannot prove
// which product shipped in a particular box.
export const shippedProductPhotoSource = recordWorkSource({
  id: "shipment-product-photo",
  entity: "product",
  family: "research",
  executor: "external",
  inputLabel: "Recently shipped products missing photos",
  reason: "Find a photo of the exact product and variant.",
  read: ({ visiblePurchase }) => ({
    from: sql`${product} JOIN (
      SELECT ${shipmentItem.productId} as item_id, max(${shipmentDay}) as day
      FROM ${shipment} JOIN ${shipmentItem} ON ${shipmentItem.shipmentId}=${shipment.id}
      WHERE ${and(recentIncoming(), visiblePurchase?.includes(sql`${shipment.purchaseId}`))}
      GROUP BY ${shipmentItem.productId}
    ) shipped ON shipped.item_id=${product.id}`,
    eligible: and(
      notDeleted(product),
      sql`NOT ${productHasDisplayableImageSql(product.id)}`,
    ),
    columns: {
      id: sql`${product.shortcode}`,
      name: sql`${product.name}`,
      date: sql`shipped.day`,
      shared: true,
    },
  }),
});
