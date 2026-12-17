import { emailStructuredSignals } from "@cubby/schemas/email-fields";
import { sql, type SQL } from "drizzle-orm";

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

export function exactShipmentTrackingSql(number: SQL) {
  return sql`upper(regexp_replace(${number}, '[^A-Za-z0-9]', '', 'g'))`;
}

const carrierParcelSource =
  emailStructuredSignals.shape.parcels.element.shape.source.enum.carrier_email;

function notificationAddress(message: SQL) {
  return sql`lower(btrim(coalesce(substring(${message}.sender from '<([^<>]+)>[[:space:]]*$'), ${message}.sender, '')))`;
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
    AND substring(${message}.subject from '^USPS® Expected Delivery (?:on|by) .+ ([0-9]{20,38})$') = ${tracking}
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
