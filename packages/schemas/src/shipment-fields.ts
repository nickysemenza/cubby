import { z } from "zod";
import { shortcodeSchema } from "./identifier-fields";
import type { ColorToken } from "./values/enum-palette";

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

/**
 * Carrier families Cubby recognizes from printed numbers, tracking hosts and
 * literal carrier names. Identity still belongs to Vendors; these only name
 * which canonical Vendor to look up. LaserShip merged into OnTrac and Cirro
 * rebranded as GOFO, so their legacy spellings resolve to the current family.
 */
const SHIPMENT_CARRIER_FAMILIES = [
  "UPS",
  "FedEx",
  "USPS",
  "OnTrac",
  "Amazon Shipping",
  "GOFO",
  "UniUni",
  "DHL",
  "SpeedX",
  "Veho",
  "Better Trucks",
  "Pitney Bowes",
  "GLS",
  "SwiftX",
  "Yanwen",
] as const;
export const shipmentCarrierFamily = z.enum(SHIPMENT_CARRIER_FAMILIES);
export type ShipmentCarrierFamily = z.infer<typeof shipmentCarrierFamily>;

/**
 * Prefixed tracking formats that identify their carrier without context.
 * `contextual` formats are only read when the message or link already names
 * that carrier, since their prefix is short enough to collide with order or
 * reference numbers.
 */
export const PREFIXED_CARRIER_TRACKING: readonly {
  carrier: ShipmentCarrierFamily;
  pattern: string;
  contextual?: RegExp;
}[] = [
  { carrier: "Amazon Shipping", pattern: "TB[ACM][0-9]{9,12}" },
  { carrier: "OnTrac", pattern: "1LS[0-9A-Z]{10,20}" },
  { carrier: "GOFO", pattern: "GFUS[0-9A-Z]{8,20}" },
  {
    carrier: "GOFO",
    pattern: "CR[0-9]{10,22}(?:[A-Z]{2})?",
    contextual: /\b(?:gofo|cirro)/iu,
  },
  { carrier: "UniUni", pattern: "UUS[0-9A-Z]{10,20}" },
  { carrier: "DHL", pattern: "GM[0-9]{16,22}" },
  {
    carrier: "SpeedX",
    pattern: "SPX[A-Z0-9]{10,20}",
    contextual: /\bspeed ?x\b/iu,
  },
  { carrier: "SwiftX", pattern: "SWX[0-9]{12,22}" },
  { carrier: "Yanwen", pattern: "YWE[0-9]{12,20}" },
];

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

export const normalizeShipmentTrackingNumber = (value: string) =>
  value.replaceAll(/\s/gu, "").toUpperCase();

export function shipmentTrackingIdentityNumber(value: string) {
  const normalized = normalizeShipmentTrackingNumber(value);
  return USPS_TRACKING_NUMBER_PATTERN.exec(normalized)?.[1] ?? normalized;
}

/**
 * The key two printed tracking numbers are compared by: punctuation removed,
 * then the USPS routing prefix. Compute it for both sides. Never store it, and
 * never look it up against a stored `shipmentTrackingIdentityNumber`, which
 * keeps hyphens. SQL twin: `shipmentTrackingComparisonKeySql`.
 */
export const shipmentTrackingComparisonKey = (value: string) =>
  shipmentTrackingIdentityNumber(value.replaceAll(/[^A-Za-z0-9]/gu, ""));

export const shipmentEventKind = z.enum([
  "label_created",
  "vendor_shipped",
  "carrier_possession",
  "in_transit",
  "out_for_delivery",
  "delivery_attempt",
  // A seller or carrier notice that the parcel is late; pair it with an
  // `estimate` observation carrying the revised ETA when one is printed.
  "delayed",
  "delivered",
  "exception",
  "returned",
  "cancelled",
  "unknown",
]);
export const shipmentStatusSchema = z.enum([
  ...shipmentEventKind.options,
  "created",
]);

/** Normalized delivery state for one Shipment. */
const shipmentDeliveryStatus = z.enum([
  "delivered",
  "out_for_delivery",
  "in_transit",
  "delayed",
  "exception",
  "pending",
]);
export type ShipmentDeliveryStatus = z.infer<typeof shipmentDeliveryStatus>;

/** Cross-source order delivery progress across linked Shipments. */
export const effectiveDeliveryStatus = z.enum([
  ...shipmentDeliveryStatus.options,
  "delivered_partially",
]);
export type EffectiveDeliveryStatus = z.infer<typeof effectiveDeliveryStatus>;

export const EFFECTIVE_DELIVERY_STATUS_OPTIONS = [
  { value: "delivered", label: "Delivered", color: "positive" },
  { value: "delivered_partially", label: "Partially delivered", color: "info" },
  { value: "out_for_delivery", label: "Out for delivery", color: "info" },
  { value: "in_transit", label: "In transit", color: "info" },
  { value: "delayed", label: "Delayed", color: "warning" },
  { value: "exception", label: "Exception", color: "destructive" },
  { value: "pending", label: "Pending", color: "neutral-status" },
] as const satisfies readonly {
  value: EffectiveDeliveryStatus;
  label: string;
  color: ColorToken;
}[];

export const SHIPMENT_STATUS_LABELS = {
  label_created: "Label created",
  vendor_shipped: "Shipped",
  carrier_possession: "With carrier",
  in_transit: "In transit",
  out_for_delivery: "Out for delivery",
  delivery_attempt: "Delivery attempt",
  delayed: "Delayed",
  delivered: "Delivered",
  exception: "Delivery exception",
  returned: "Returned",
  cancelled: "Cancelled",
  unknown: "Unknown",
  created: "Created",
  pending: "Label created",
} as const satisfies Record<
  z.infer<typeof shipmentStatusSchema> | "pending",
  string
>;

export function shipmentStatusLabel(status: string): string {
  return Object.hasOwn(SHIPMENT_STATUS_LABELS, status)
    ? SHIPMENT_STATUS_LABELS[status as keyof typeof SHIPMENT_STATUS_LABELS]
    : SHIPMENT_STATUS_LABELS.unknown;
}

/** Reconciled event facts are published as one revision for all list projections. */
export const shipmentEventSummarySchema = z.object({
  firstEventDate: z.string().nullable(),
  lastEventDate: z.string().nullable(),
  eventSpanHours: z.number().nonnegative().nullable(),
  eventSpanLabel: z.string().nullable(),
  eventCount: z.number().int().nonnegative(),
  shipmentStatus: shipmentStatusSchema.optional(),
  activityDate: z
    .string()
    .refine((value) => z.iso.date().safeParse(value).success)
    .optional(),
});

/**
 * Direction relative to the household. `return` is a parcel the household sends
 * back to the seller of an existing Purchase (a return label); like `outgoing`
 * it never counts as an arriving package.
 */
export const shipmentPurpose = z.enum([
  "incoming",
  "outgoing",
  "return",
  "unknown",
]);
export type ShipmentPurpose = z.infer<typeof shipmentPurpose>;

// Only apply to live, purchase-linked shipments. A return, a label bought
// for someone else and an unresolved direction need different evidence.
export function expectsPurchaseItems(purpose: ShipmentPurpose) {
  return purpose === shipmentPurpose.enum.incoming;
}

const salesRef = <
  E extends "purchase" | "expense" | "ledgerParty" | "shipment",
>(
  entity: E,
) => z.object({ id: shortcodeSchema(entity), name: z.string() });
const salePurchase = salesRef("purchase");
const saleExpense = salesRef("expense");
const saleMember = salesRef("ledgerParty");
const minorUnits = z.number().int();

export const shipmentSaleSeller = z.union([
  shortcodeSchema("ledgerParty"),
  z.literal("unknown"),
]);

export const shipmentSalesInput = z.strictObject({
  seller: shipmentSaleSeller.optional(),
});

export const shipmentSalesOutput = z.object({
  members: z.array(saleMember),
  sales: z.array(
    z.object({
      purchase: salePurchase,
      seller: saleMember.nullable(),
      date: z.iso.date().nullable(),
      pickup: z.boolean(),
      shipments: z.array(salesRef("shipment")),
      items: z.array(
        z.object({
          expense: saleExpense,
          quantity: z.number().positive().nullable(),
        }),
      ),
      acquisitionLines: z.array(saleExpense),
      soldForMinor: minorUnits,
      feesMinor: minorUnits,
      otherMinor: minorUnits,
      netMinor: minorUnits,
      paidMinor: minorUnits.nullable(),
      gainMinor: minorUnits.nullable(),
    }),
  ),
  summary: z.object({
    count: z.number().int().nonnegative(),
    knownCount: z.number().int().nonnegative(),
    netMinor: minorUnits,
    gainMinor: minorUnits.nullable(),
  }),
});

export type ShipmentSalesInput = z.infer<typeof shipmentSalesInput>;
export type ShipmentSalesOutput = z.infer<typeof shipmentSalesOutput>;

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
