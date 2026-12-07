import { sql } from "drizzle-orm";

import { shipmentSourceCapture } from "~/server/db/schema";
import { defineEvidence, rowKey } from "~/server/kernel/declare";

/** Original captures are immutable; package identities are supplied by their observations. */
export const shipmentCaptureEvidence = defineEvidence({
  kind: "shipment.capture",
  table: shipmentSourceCapture,
  keys: (row) => [
    rowKey("ShipmentSourceCapture", row.id),
    `shipment:source:${row.sourceKey}`,
    ...(row.emailId ? [rowKey("Email", row.emailId)] : []),
    ...(row.shopOrderId ? [rowKey("ShopOrder", row.shopOrderId)] : []),
  ],
  discovers: (row) =>
    row.emailId ? [{ kind: "emailState", key: row.emailId }] : [],
  ownership: {
    key: sql`${shipmentSourceCapture.actorUserId}`,
    userId: sql`${shipmentSourceCapture.actorUserId}`,
  },
});
