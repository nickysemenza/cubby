import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";

import { householdDaysAgo } from "~/lib/household-date";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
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
