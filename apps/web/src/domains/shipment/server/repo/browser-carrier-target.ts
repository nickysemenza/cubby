import {
  browserEvidenceDestination,
  parcelSourceDestination,
  type BrowserEvidenceCarrier,
} from "@cubby/schemas/browser-repair";
import { eq, and, desc, isNotNull, sql } from "drizzle-orm";

import type { CaptureMember } from "~/domains/retailer-capture/server/repo/grants";
import { memberOwnsPurchase } from "~/domains/retailer-capture/server/repo/purchase-scope";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, shipment, vendor, run } from "~/server/db/schema";

import {
  carrierFamilyName,
  normalizeTrackingNumber,
} from "./carrier-recognition";
import {
  loadShipmentDeliveryStates,
  shipmentObservationDaySql,
  type ShipmentDeliveryState,
} from "./delivery-state";

// A historical import can create a new row for an expired tracking number.
// Prefer the parcel's own dates. The purchase dates an otherwise undated label.
function currentParcel(
  state: ShipmentDeliveryState | undefined,
  purchaseDate: string | null,
  cutoff: string,
) {
  if (!state || state.lifecycle === "closed") return false;
  const day =
    [state.lastEventDay, state.etaDay]
      .filter((date): date is string => !!date)
      .sort()
      .at(-1) ?? purchaseDate;
  return !!day && day >= cutoff;
}

/** Only a live, member-owned Purchase shipment with an explicit carrier can be read. */
export async function readBrowserCarrierTarget(
  db: Database,
  member: CaptureMember,
  shipmentCode: string,
  carrier: BrowserEvidenceCarrier,
  automatic: boolean,
) {
  const [record] = await repositoryQueries(db)
    .select({
      purchaseDate: purchase.date,
      shipmentId: shipment.id,
      purchaseId: purchase.id,
      carrierId: vendor.id,
      carrierName: vendor.name,
      trackingNumber: shipment.trackingNumber,
    })
    .from(shipment)
    .innerJoin(purchase, eq(shipment.purchaseId, purchase.id))
    .innerJoin(vendor, eq(shipment.carrierId, vendor.id))
    .where(
      and(
        eq(shipment.shortcode, shipmentCode),
        automatic ? eq(shipment.purpose, "incoming") : undefined,
        memberOwnsPurchase(member),
        notDeleted(shipment),
        notDeleted(purchase),
        notDeleted(vendor),
      ),
    )
    .for("share", { of: [shipment, purchase, vendor] })
    .limit(1);
  if (!record) return null;
  const { purchaseDate, ...row } = record;
  if (
    !row.trackingNumber ||
    carrierFamilyName(row.carrierName)?.toLowerCase() !== carrier
  )
    return null;
  const target = {
    kind: "carrier_tracking" as const,
    carrier,
    trackingNumber: normalizeTrackingNumber(row.trackingNumber),
  };
  if (!browserEvidenceDestination(target)) return null;
  const state = (await loadShipmentDeliveryStates(db, [row.shipmentId])).get(
    row.shipmentId,
  );
  if (
    automatic &&
    !currentParcel(
      state,
      purchaseDate,
      shiftPlainDate(householdLocalDate(), -30),
    )
  )
    return null;
  return { row, target, covered: state?.lifecycle === "closed" };
}

/** Only the exact, same-member Shop fulfillment on the active order.
 * Read the distinct candidate paths, never the full order payload. */
export async function savedCarrierLink(
  db: Database,
  member: CaptureMember,
  code: string,
  carrier: BrowserEvidenceCarrier,
  number: string,
  allowPath: boolean,
) {
  const rows = await repositoryQueries(db).execute<{ url: string }>(sql`
    SELECT DISTINCT ev->>'tracking_url' AS url
    FROM "Shipment" s JOIN "Purchase" ON "Purchase".id=s."purchaseId"
    JOIN "ShopOrder" so ON so."linkedPurchaseId"="Purchase".id
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(so."rawPayload"#>'{fulfillment,events}')='array'
      THEN coalesce(nullif(so."rawPayload"#>'{fulfillment,events}', '[]'::jsonb),jsonb_build_array(so."rawPayload")) ELSE jsonb_build_array(so."rawPayload") END) ev
    WHERE s.shortcode=${code} AND ${notDeleted("s")} AND ${notDeleted(purchase)} AND ${memberOwnsPurchase(member)}
      AND ${notDeleted("so")} AND so."ledgerPartyId"=${member.ledgerPartyId}
      AND coalesce(ev->>'tracking_number',ev#>>'{tracking,number}')=${number}
      AND coalesce(ev#>>'{tracking,number}',ev->>'tracking_number')=${number}
      AND length(ev->>'tracking_url') BETWEEN 1 AND 512
    LIMIT 2`);
  const [one] = rows.rows;
  if (rows.rows.length !== 1 || !one) return;
  return parcelSourceDestination(carrier, number, one.url, allowPath)?.href;
}

/** Find recent open parcels. Continuing reviews check the current binding and cooldown at approval. */
export async function carrierCandidates(
  db: Database,
  member: CaptureMember,
  enabled: readonly BrowserEvidenceCarrier[],
  parcelReview = false,
) {
  const cutoff = shiftPlainDate(householdLocalDate(), -30);
  const rows = await repositoryQueries(db)
    .select({
      id: shipment.id,
      code: shipment.shortcode,
      purchaseDate: purchase.date,
      name: vendor.name,
      number: shipment.trackingNumber,
    })
    .from(shipment)
    .innerJoin(purchase, eq(shipment.purchaseId, purchase.id))
    .innerJoin(vendor, eq(shipment.carrierId, vendor.id))
    .where(
      and(
        memberOwnsPurchase(member),
        notDeleted(shipment),
        notDeleted(purchase),
        notDeleted(vendor),
        eq(shipment.purpose, "incoming"),
        isNotNull(shipment.trackingNumber),
        // Keep an old order when a later scan or forecast can still qualify
        // it. The shared lifecycle below decides which event actually counts.
        sql`(${purchase.date} >= ${cutoff}::date or exists (
          select 1 from "ShipmentObservation" o
          where o."shipmentId" = ${shipment.id} and o."supersededById" is null
            and ${shipmentObservationDaySql} >= ${cutoff}::date))`,
        parcelReview
          ? undefined
          : sql`not exists (select 1 from ${run} where ${run.actorUserId} = ${member.userId}
        and ${run.ledgerPartyId} = ${member.ledgerPartyId}
        and ${run.input}->>'kind' = 'browser_evidence'
        and ${run.input}->'approval'->>'shipment' = ${shipment.shortcode}
        and ${run.createdAt} >= ${shipment.updatedAt})`,
      ),
    )
    .orderBy(desc(purchase.date), desc(shipment.id));
  // A page of newer closed or unsupported shipments must not hide open ones.
  // Batch lifecycle reads before applying the 30-day window. The grant fence
  // still revalidates the selected parcel and its number under lock.
  const candidates = rows.flatMap(
    ({ id, code, name, number, purchaseDate }) => {
      const family = carrierFamilyName(name)?.toLowerCase();
      const carrier = enabled.find((value) => value === family);
      if (
        !carrier ||
        !number ||
        !browserEvidenceDestination({
          kind: "carrier_tracking",
          carrier,
          trackingNumber: normalizeTrackingNumber(number),
        })
      )
        return [];
      return [{ id, code, carrier, purchaseDate }];
    },
  );
  const states = await loadShipmentDeliveryStates(
    db,
    candidates.map((row) => row.id),
  );
  return candidates.filter((row) =>
    currentParcel(states.get(row.id), row.purchaseDate, cutoff),
  );
}
