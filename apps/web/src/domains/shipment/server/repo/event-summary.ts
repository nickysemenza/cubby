import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull } from "drizzle-orm";

import {
  classifyShipmentActivity,
  reconcileShipmentTimeline,
  shipmentEventSummary,
} from "~/domains/shipment/server/repo/timeline";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { shipment, shipmentObservation } from "~/server/db/schema";
import type {
  DerivedCompute,
  DerivedComputed,
} from "~/server/generic/derived/repo/compute";

/** Reconcile once per claimed batch; ordinary reads never load observations. */
const eventSummaryCompute: DerivedCompute = async (db, ids) => {
  if (ids.length === 0) return new Map();
  const shipmentIds = ids.map((id) => parseEntityId("shipment", id));
  const records = await unwrapDb(db)
    .select({
      id: shipment.id,
      createdAt: shipment.createdAt,
      observationId: shipmentObservation.id,
      event: shipmentObservation.event,
    })
    .from(shipment)
    .leftJoin(
      shipmentObservation,
      and(
        eq(shipment.id, shipmentObservation.shipmentId),
        isNull(shipmentObservation.supersededById),
      ),
    )
    .where(and(notDeleted(shipment), inArray(shipment.id, shipmentIds)));
  const groups = new Map<
    string,
    {
      createdAt: Date;
      observations: Parameters<typeof reconcileShipmentTimeline>[0][number][];
    }
  >();
  for (const record of records) {
    const group = groups.get(record.id) ?? {
      createdAt: record.createdAt,
      observations: [],
    };
    if (record.observationId && record.event)
      group.observations.push({
        id: record.observationId,
        event: record.event,
        superseded: false,
      });
    groups.set(record.id, group);
  }
  const out = new Map<string, DerivedComputed>();
  for (const [id, { observations, createdAt }] of groups) {
    const timeline = reconcileShipmentTimeline(observations);
    const value = {
      ...shipmentEventSummary(timeline),
      ...classifyShipmentActivity(timeline, createdAt),
    };
    out.set(id, { value, sort: null });
  }
  return out;
};

export const shipmentDerivedComputes = {
  "shipment.eventSummary": eventSummaryCompute,
};
