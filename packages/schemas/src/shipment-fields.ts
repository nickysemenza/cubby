import { z } from "zod";
import { shortcodeSchema } from "./identifier-fields";

export const SHIPMENT_IDENTITY_PERIOD_DAYS = 60;

/**
 * Carrier tracking identity is shared by mail extraction and Shipment SQL.
 * Keep the USPS routing prefix and printable suffix here so JS and PostgreSQL
 * use the same anchored grammar. Numeric classes intentionally use `[0-9]`
 * rather than runtime-specific shorthand.
 */
export const SHIPMENT_TRACKING_GRAMMAR = {
  token: { minLength: 8, maxLength: 40, characters: "A-Z0-9" },
  usps: {
    routingPrefix: "420[0-9]{5}(?:[0-9]{4})?",
    suffix: "9[1-5](?:[0-9]{18,20}|[0-9]{24})",
    international: "[A-Z]{2}[0-9]{9}US",
  },
  ups: "1Z[0-9A-Z]{16}",
  ontrac: "[CD][0-9]{14}",
  fedex: { lengths: [12, 15, 20, 22] },
} as const;

export const USPS_TRACKING_NUMBER_PATTERN = new RegExp(
  `^(?:${SHIPMENT_TRACKING_GRAMMAR.usps.routingPrefix})?(${SHIPMENT_TRACKING_GRAMMAR.usps.suffix})$`,
  "u",
);
export const USPS_INTERNATIONAL_TRACKING_PATTERN = new RegExp(
  `^${SHIPMENT_TRACKING_GRAMMAR.usps.international}$`,
  "u",
);
export const UPS_TRACKING_NUMBER_PATTERN = new RegExp(
  `^${SHIPMENT_TRACKING_GRAMMAR.ups}$`,
  "u",
);
export const ONTRAC_TRACKING_NUMBER_PATTERN = new RegExp(
  `^${SHIPMENT_TRACKING_GRAMMAR.ontrac}$`,
  "u",
);
export const USPS_ROUTING_PREFIX_PATTERN = new RegExp(
  `^${SHIPMENT_TRACKING_GRAMMAR.usps.routingPrefix}$`,
  "u",
);

/** SQL body for shipment_tracking_key; kept byte-for-byte compatible with the
 * installed desired definition unless this grammar itself changes. */
export const SHIPMENT_TRACKING_KEY_SQL = `SELECT regexp_replace(upper(regexp_replace(value, '[[:space:]]', '', 'g')),\n    '^${SHIPMENT_TRACKING_GRAMMAR.usps.routingPrefix}(${SHIPMENT_TRACKING_GRAMMAR.usps.suffix})$', '\\1')`;

export const normalizeShipmentTrackingNumber = (value: string) =>
  value.replaceAll(/\s/gu, "").toUpperCase();

export function shipmentTrackingIdentityNumber(value: string) {
  const normalized = normalizeShipmentTrackingNumber(value);
  return USPS_TRACKING_NUMBER_PATTERN.exec(normalized)?.[1] ?? normalized;
}

/** Reconciled event facts are published as one revision for all list projections. */
export const shipmentEventSummarySchema = z.object({
  firstEventDate: z.string().nullable(),
  lastEventDate: z.string().nullable(),
  eventSpanHours: z.number().nonnegative().nullable(),
  eventSpanLabel: z.string().nullable(),
  eventCount: z.number().int().nonnegative(),
});

export const shipmentPurpose = z.enum(["incoming", "outgoing", "unknown"]);
export type ShipmentPurpose = z.infer<typeof shipmentPurpose>;

const shipmentExtraTrackingNumber = z.object({
  carrierId: shortcodeSchema("vendor").nullable(),
  carrierName: z.string().nullable(),
  trackingNumber: z.string().min(1),
});
export const shipmentExtraTrackingNumbers = z.array(
  shipmentExtraTrackingNumber,
);
export type ShipmentExtraTrackingNumber = z.infer<
  typeof shipmentExtraTrackingNumber
>;
/**
 * `extraTrackingNumbers` on `entity.update`. Source intake owns adding a reference;
 * a member removes one by its key, so a stale client cannot drop one it never saw.
 */
export const shipmentExtraTrackingNumberRemovals = z
  .array(
    z
      .strictObject({
        op: z.literal("remove"),
        key: z.strictObject({
          trackingNumber: shipmentExtraTrackingNumber.shape.trackingNumber,
          carrierId: shipmentExtraTrackingNumber.shape.carrierId,
        }),
      })
      .meta({ id: "ShipmentExtraTrackingNumberRemoval" }),
  )
  .min(1)
  .describe(
    "References to remove by tracking number and carrier; every key must be present.",
  );
export type ShipmentExtraTrackingNumberRemovals = z.infer<
  typeof shipmentExtraTrackingNumberRemovals
>;
