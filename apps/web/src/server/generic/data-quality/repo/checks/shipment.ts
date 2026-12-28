import {
  datedShipmentEventTime,
  type ShipmentObservationInput,
} from "@cubby/schemas/shipment-evidence";
import { expectsPurchaseItems } from "@cubby/schemas/shipment-fields";
import { and, eq, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { purchase, shipment, shipmentObservation } from "~/server/db/schema";
import { loadShipmentQualityCheckHooks } from "~/server/entity-kernel/plugins";
import { not, present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

/** Bump when the rules or their declared scoring metadata change. */
const SHIPMENT_QUALITY_RULES_VERSION = 6;

export const shipmentChecks = defineStoredEntityChecks({
  entity: "shipment",
  table: shipment,
  rulesVersion: SHIPMENT_QUALITY_RULES_VERSION,
  load: loadShipmentQualityRecords,
  facts: {
    purchaseId: "linked purchase",
    livePurchaseId: "current purchase",
    purchaseAssociationReviewed: "reviewed as not a purchase",
    itemConflict: "has item conflict",
  },
  checks: {
    shipment_purpose: { pass: { purpose: not("unknown") } },
    // Reviewed null is a deliberate non-purchase decision; a deleted link is not.
    shipment_purchase_association: {
      pass: {
        any: [
          { purchaseId: present, livePurchaseId: present },
          { purchaseId: null, purchaseAssociationReviewed: true },
        ],
      },
    },
    shipment_tracking_progress: {
      pass: {
        custom: {
          label: "has a movement event and a delivered event",
          test: (r) =>
            r.events.some(movement) &&
            r.events.some((event) => event.kind === "delivered"),
        },
      },
    },
    shipment_milestone_dates: {
      pass: {
        custom: {
          label: "a movement event and a delivered event are dated",
          test: (r) =>
            r.events.some((event) => movement(event) && dated(event)) &&
            r.events.some(
              (event) => event.kind === "delivered" && dated(event),
            ),
        },
      },
    },
    shipment_contents: {
      when: {
        livePurchaseId: present,
        custom: {
          label: "purpose expects purchased items",
          test: (r) => expectsPurchaseItems(r.purpose),
        },
      },
      pass: { hasItems: true },
    },
    shipment_item_integrity: { pass: { itemConflict: false } },
    shipment_chronology: {
      pass: {
        custom: {
          label: "milestone dates agree",
          test: (r) => r.milestones.conflicts.length === 0,
        },
      },
    },
  },
});

const movement = (event: { kind: string }) =>
  [
    "carrier_possession",
    "in_transit",
    "out_for_delivery",
    "delivery_attempt",
    "delayed",
  ].includes(event.kind);
// A local clock with a calendar date counts as dated without inventing an instant.
const dated = (event: { time: ShipmentObservationInput["time"] }) =>
  datedShipmentEventTime.safeParse(event.time).success;

async function loadShipmentQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  const { parcelItemProblems, reconcileShipmentTimeline, shipmentMilestones } =
    await loadShipmentQualityCheckHooks();
  const problems = await parcelItemProblems(db, ids);
  // One source query for the whole page, including parcels with no observations.
  const rows = await unwrapDb(db)
    .select({
      id: shipment.id,
      shortcode: shipment.shortcode,
      purpose: shipment.purpose,
      purchaseId: shipment.purchaseId,
      purchaseAssociationReviewed: shipment.purchaseAssociationReviewed,
      livePurchaseId: purchase.id,
      hasItems: sql<boolean>`exists(select 1 from "ShipmentItem" i where i."shipmentId" = ${shipment.id})`,
      observation: shipmentObservation,
    })
    .from(shipment)
    .leftJoin(
      purchase,
      and(eq(purchase.id, shipment.purchaseId), notDeleted(purchase)),
    )
    .leftJoin(
      shipmentObservation,
      eq(shipmentObservation.shipmentId, shipment.id),
    )
    .where(
      and(
        notDeleted(shipment),
        sql`${shipment.id} = ANY(${uuidArrayParam(ids)})`,
      ),
    );
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const group = groups.get(row.id) ?? [];
    group.push(row);
    groups.set(row.id, group);
  }
  return [...groups.values()].map((group) => {
    const row = group[0]!;
    const timeline = reconcileShipmentTimeline(
      group.flatMap(({ observation }) =>
        observation
          ? [
              {
                id: observation.id,
                event: observation.event,
                superseded: observation.supersededById !== null,
              },
            ]
          : [],
      ),
    );
    const events = timeline
      .map(({ event }) => event)
      .filter((event) => event.timeBasis !== "estimate");
    return {
      id: row.id,
      hasItems: row.hasItems,
      itemConflict: problems.has(row.id),
      shortcode: row.shortcode,
      purpose: row.purpose,
      purchaseId: row.purchaseId,
      purchaseAssociationReviewed: row.purchaseAssociationReviewed,
      livePurchaseId: row.livePurchaseId,
      events,
      // The Purchase has a calendar date, not an observed order instant.
      milestones: shipmentMilestones(events, null),
    };
  });
}
