import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";

import { householdDaysAgo } from "~/lib/household-date";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
import { shipment, shipmentObservation } from "~/server/db/schema";
import { sqlEnumList } from "~/server/db/sql-enum";
import { recordWorkSource } from "~/server/generic/work-queue/repo/record-source";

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
  read: () => ({
    from: shipment,
    eligible: and(
      notDeleted(shipment),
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
