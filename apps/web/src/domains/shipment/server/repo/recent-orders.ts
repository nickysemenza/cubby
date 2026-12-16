import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";

import { householdDaysAgo } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql, textArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { shipment } from "~/server/db/schema";

export const shipmentDay = householdDaySql(sql`${shipment.createdAt}`);

export const recentIncoming = () =>
  and(
    notDeleted(shipment),
    eq(shipment.purpose, shipmentPurpose.enum.incoming),
    sql`${shipmentDay} >= ${householdDaysAgo(30)}::date`,
  );

export const unlinkedShipmentOrder = () =>
  and(
    recentIncoming(),
    isNull(shipment.purchaseId),
    eq(shipment.purchaseAssociationReviewed, false),
    isNotNull(shipment.orderId),
    sql`btrim(${shipment.orderId}) <> ''`,
  );

// A parcel can reorder already authorized leads. It never supplies a new
// order number or establishes who owns an order.
export async function prioritizeShippedOrders(
  db: Database,
  orders: readonly string[],
) {
  const unique = [...new Set(orders)];
  if (unique.length < 2) return unique;
  const rows = await repositoryQueries(db)
    .select({ number: shipment.orderId })
    .from(shipment)
    .where(
      and(
        recentIncoming(),
        sql`${shipment.orderId} = ANY(${textArrayParam(unique)})`,
        sql`(${shipment.purchaseId} IS NOT NULL OR NOT ${shipment.purchaseAssociationReviewed})`,
      ),
    )
    .groupBy(shipment.orderId)
    .orderBy(sql`max(${shipment.createdAt}) desc`, shipment.orderId);
  return [
    ...new Set([
      ...rows.flatMap((row) => (row.number ? [row.number] : [])),
      ...unique,
    ]),
  ];
}
