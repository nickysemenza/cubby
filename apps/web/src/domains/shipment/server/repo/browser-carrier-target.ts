import {
  browserEvidenceDestination,
  type BrowserEvidenceCarrier,
} from "@cubby/schemas/browser-repair";
import { eq, and, desc, isNotNull, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, shipment, vendor, run } from "~/server/db/schema";
import type { CaptureMember } from "~/server/domains/retailer-capture/repo/grants";
import { memberOwnsPurchase } from "~/server/domains/retailer-capture/repo/purchase-scope";

import {
  carrierFamilyName,
  normalizeTrackingNumber,
} from "./carrier-recognition";
import { loadShipmentDeliveryStates } from "./delivery-state";

/** Only a live, member-owned Purchase shipment with an explicit carrier can be read. */
export async function readBrowserCarrierTarget(
  db: Database,
  member: CaptureMember,
  shipmentCode: string,
  carrier: BrowserEvidenceCarrier,
) {
  const [row] = await repositoryQueries(db)
    .select({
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
        memberOwnsPurchase(member),
        notDeleted(shipment),
        notDeleted(purchase),
        notDeleted(vendor),
      ),
    )
    .for("share", { of: [shipment, purchase, vendor] })
    .limit(1);
  if (
    !row?.trackingNumber ||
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
  return { row, target, covered: state?.lifecycle === "closed" };
}

/** Skip already attempted parcels, including refusals, until the tracking binding changes. */
export async function carrierCandidates(db: Database, member: CaptureMember) {
  const rows = await repositoryQueries(db)
    .select({ code: shipment.shortcode, name: vendor.name })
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
        sql`${shipment.createdAt} > now() - interval '30 days'`,
        sql`not exists (select 1 from ${run} where ${run.actorUserId} = ${member.userId}
        and ${run.ledgerPartyId} = ${member.ledgerPartyId}
        and ${run.input}->>'kind' = 'browser_evidence'
        and ${run.input}->'approval'->>'shipment' = ${shipment.shortcode}
        and ${run.createdAt} >= ${shipment.updatedAt})`,
      ),
    )
    .orderBy(desc(shipment.createdAt), desc(shipment.id))
    .limit(24);
  return rows.map((row) => ({
    code: row.code,
    carrier: carrierFamilyName(row.name)?.toLowerCase(),
  }));
}
