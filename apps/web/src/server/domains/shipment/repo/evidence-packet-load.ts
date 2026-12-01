import type { ShipmentObservationInput } from "@cubby/schemas/shipment-evidence";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { requested } from "~/server/db/helpers/requested";
import { shipment, shipmentObservation } from "~/server/db/schema";

import {
  identityCandidateSchema,
  identityWindowSchema,
} from "./evidence-packet-plan";
import { packageFields, type SourcePackage } from "./observation-rows";

export async function loadSourcePackages(db: Database, sourceKey: string) {
  return getDb(db)
    .select(packageFields)
    .from(shipmentObservation)
    .where(
      and(
        eq(shipmentObservation.kind, "package"),
        eq(shipmentObservation.sourceKey, sourceKey),
      ),
    );
}
export async function loadAliasBindings(
  db: Database,
  sourceKey: string,
  number: string,
) {
  const database = getDb(db);
  return database
    .select(packageFields)
    .from(shipmentObservation)
    .innerJoin(shipment, eq(shipment.id, shipmentObservation.packageShipmentId))
    .where(
      and(
        eq(shipmentObservation.sourceKey, sourceKey),
        sql`(EXISTS (SELECT 1 FROM ${shipmentObservation} e WHERE e."sourcePackageId" = ${shipmentObservation.receiptId} AND shipment_tracking_key(e.event->>'trackingNumber') = shipment_tracking_key(${number})) OR shipment_tracking_key(${shipment.trackingNumber}) = shipment_tracking_key(${number}) OR EXISTS (SELECT 1 FROM jsonb_array_elements(${shipment.extraTrackingNumbers}) ref WHERE shipment_tracking_key(ref->>'trackingNumber') = shipment_tracking_key(${number})))`,
      ),
    );
}
export async function loadRetiredPackage(
  db: Database,
  sourcePackages: readonly SourcePackage[],
) {
  const ids = requested(
    sourcePackages.map((known) => ({
      entity: "shipment",
      id: known.shipmentId,
    })),
  );
  const [retired] = await getDb(db)
    .select({ id: shipment.id })
    .from(shipment)
    .where(
      and(
        ids.match({ entity: "shipment", id: sql`${shipment.id}` }),
        isNotNull(shipment.deletedAt),
      ),
    )
    .limit(1);
  return retired;
}

export async function loadIdentityCandidates(
  db: Database,
  references: readonly { number: string; carrier: string | null }[],
  observations: readonly ShipmentObservationInput[],
  notificationDate: string | null,
) {
  const dates = await getDb(db).execute(
    sql`SELECT
    min(shipment_event_day(e))::text AS first, max(shipment_event_day(e))::text AS last
    FROM jsonb_array_elements(${JSON.stringify(observations)}::jsonb) e`,
    "objects",
  );
  const observedWindow = identityWindowSchema.parse(dates[0]);
  const window = {
    first: observedWindow.first ?? notificationDate,
    last: observedWindow.last ?? notificationDate,
  };
  const result = await getDb(db).execute(
    sql`SELECT id, shortcode, purchase_id,
    first_day::text, last_day::text, carrier_conflict FROM shipment_identity_candidates(
    (SELECT coalesce(jsonb_agg(jsonb_build_object('trackingNumber', r->>'trackingNumber',
      'carrier', shipment_carrier_key(r->>'carrier'))), '[]'::jsonb)
     FROM jsonb_array_elements(${JSON.stringify(references.map((ref) => ({ trackingNumber: ref.number, carrier: ref.carrier })))}::jsonb) r),
    ${window.first}::date, ${window.last}::date)`,
    "objects",
  );
  return {
    window,
    candidates: z.array(identityCandidateSchema).parse(result),
  };
}
