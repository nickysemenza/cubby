import { emailStructuredSignals } from "@cubby/schemas/email-fields";
import { sql, type SQL } from "drizzle-orm";

// Require a current deterministic feed signal as well as the notification
// mailbox. A carrier's domain also sends account, billing and merchant mail.
const feedSenders = [
  [
    "usps_informed_delivery",
    "^(uspsinformeddelivery@email\\.informeddelivery\\.usps\\.com|auto-reply@tracking\\.usps\\.com)$",
  ],
  ["usps_expected_delivery", "^auto-reply@usps\\.com$"],
  ["ups_my_choice", "^(mcinfo|pkginfo)@ups\\.com$"],
  ["fedex_delivery_manager", "^trackingupdates@fedex\\.com$"],
  ["dhl_on_demand", "^noreply@od\\.dhl\\.com$"],
] as const;

export function exactShipmentTrackingSql(number: SQL) {
  return sql`upper(regexp_replace(${number}, '[^A-Za-z0-9]', '', 'g'))`;
}

const carrierParcelSource =
  emailStructuredSignals.shape.parcels.element.shape.source.enum.carrier_email;

export function carrierNotificationSql(message: SQL, tracking: SQL) {
  const address = sql`lower(btrim(coalesce(substring(${message}.sender from '<([^<>]+)>[[:space:]]*$'), ${message}.sender, '')))`;
  const feed = sql`${message}."structuredSignals"->>'carrierFeed'`;
  const senderMatches = sql.join(
    feedSenders.map(
      ([name, pattern]) => sql`(${feed} = ${name} AND ${address} ~ ${pattern})`,
    ),
    sql` OR `,
  );
  return sql`coalesce(
    ${message}."mailKeysChecksum" = ${message}.checksum
    AND (${senderMatches})
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(${message}."structuredSignals"->'parcels') = 'array'
          THEN ${message}."structuredSignals"->'parcels' ELSE '[]'::jsonb END
      ) parcel
      WHERE parcel->>'source' = ${carrierParcelSource}
        AND ${exactShipmentTrackingSql(sql`parcel->>'trackingNumber'`)} = ${exactShipmentTrackingSql(tracking)}
    ), false)`;
}
