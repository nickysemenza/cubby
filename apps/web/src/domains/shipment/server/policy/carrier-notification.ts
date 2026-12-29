import { emailStructuredSignals } from "@cubby/schemas/email-fields";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { sql, type SQL } from "drizzle-orm";

import { shipmentTrackingKeySql } from "~/domains/shipment/server/repo/shipment-identity-sql";
import { textArrayParam } from "~/server/db/helpers/query";
import { senderAddressSql } from "~/server/db/helpers/sender-address";

// Require a current deterministic feed signal as well as the notification
// mailbox. A carrier's domain also sends account, billing and merchant mail.
const feedSenders = [
  [
    "usps_informed_delivery",
    "^(uspsinformeddelivery@usps\\.gov|uspsinformeddelivery@email\\.informeddelivery\\.usps\\.com|auto-reply@tracking\\.usps\\.com)$",
  ],
  ["usps_expected_delivery", "^auto-reply@usps\\.com$"],
  ["ups_my_choice", "^(mcinfo|pkginfo|auto-notify)@ups\\.com$"],
  ["fedex_delivery_manager", "^trackingupdates@fedex\\.com$"],
  ["dhl_on_demand", "^noreply@od\\.dhl\\.com$"],
] as const;

function exactShipmentTrackingSql(number: SQL) {
  return shipmentTrackingKeySql(number);
}

const carrierParcelSource =
  emailStructuredSignals.shape.parcels.element.shape.source.enum.carrier_email;

function notificationAddress(message: SQL) {
  return sql`coalesce(${senderAddressSql(sql`${message}.sender`)}, '')`;
}

export function isNotificationSenderSql(message: SQL) {
  return sql`${notificationAddress(message)} ~ ${feedSenders.map(([, pattern]) => pattern).join("|")}`;
}

export function carrierNotificationSql(message: SQL, tracking: SQL) {
  const address = notificationAddress(message);
  const feed = sql`${message}."structuredSignals"->>'carrierFeed'`;
  const senderMatches = sql.join(
    feedSenders.map(
      ([name, pattern]) => sql`(${feed} = ${name} AND ${address} ~ ${pattern})`,
    ),
    sql` OR `,
  );
  // Postal forecasts outside the structured feeds print their barcode at
  // the end of the subject. Require the complete number, never a suffix.
  return sql`coalesce((
    ${address} = 'auto-reply@usps.com'
    AND ${shipmentTrackingKeySql(sql`substring(${message}.subject from '^USPS® Expected Delivery (?:on|by) .+ ([0-9]{20,38})$')`)} = ${shipmentTrackingKeySql(tracking)}
  ) OR (
    ${message}."mailKeysChecksum" = ${message}.checksum
    AND (${senderMatches})
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(${message}."structuredSignals"->'parcels') = 'array'
          THEN ${message}."structuredSignals"->'parcels' ELSE '[]'::jsonb END
      ) parcel
      WHERE parcel->>'source' = ${carrierParcelSource}
        AND ${exactShipmentTrackingSql(sql`parcel->>'trackingNumber'`)} = ${exactShipmentTrackingSql(tracking)}
    )), false)`;
}

export const shopCheckoutPayloadKeys = [
  "order_number",
  "merchant_order_id",
  "checkout_id",
  "totals",
  "external_order_url",
] as const;

// Standalone shipments and carrier alerts can both be parsed by Shop as orders.
export function shopTrackingCandidateSql(
  row: SQL,
  carrierSeller: SQL,
): SQL<boolean> {
  return sql<boolean>`(${row}."shopifyOrderId" IS NULL AND ${row}."totalMinor" IS NULL
    AND ${row}."paymentStatus" IS NULL
    AND (${row}.source = ${shopOrderSource.enum.shipment} OR
      (${row}.source = ${shopOrderSource.enum.email} AND ${carrierSeller})))`;
}

// Intake uses the direct Purchase link when deciding whether to suppress the
// Shop account's owner claim.
export function shopTrackingOnlySql(row: SQL) {
  return sql<boolean>`(${row}."linkedPurchaseId" IS NULL
    AND NOT (${row}."rawPayload" ?| ${textArrayParam([...shopCheckoutPayloadKeys])})
    AND coalesce(${row}."rawPayload"->'line_items', '[]'::jsonb) = '[]'::jsonb
    AND ${shopTrackingCandidateSql(row, sql`upper(trim(${row}."sellerName")) = ANY(${textArrayParam(["UPS", "FEDEX", "USPS", "DHL"])})`)})`;
}
