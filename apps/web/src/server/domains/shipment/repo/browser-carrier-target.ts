import {
  browserEvidenceDestination,
  type BrowserEvidenceCarrier,
} from "@cubby/schemas/browser-repair";
import { eq, and } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, shipment, vendor } from "~/server/db/schema";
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
