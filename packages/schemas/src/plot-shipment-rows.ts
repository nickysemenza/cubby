import { z } from "zod";

import { plainDate } from "./base-entity";

export const shipmentTimingBasisSchema = z.enum(["order", "notice", "carrier"]);
export type ShipmentTimingBasisWire = z.infer<typeof shipmentTimingBasisSchema>;

export const shipmentTimingExclusionReasonSchema = z.enum([
  "missing_purchase_link",
  "multiple_order_dates",
  "notification_only_delivery",
  "conflicting_delivery_dates",
  "conflicting_delivery_times",
  "undatable_delivery",
  "coarse_delivery_time",
  "label_only",
  "missing_dispatch_notice",
  "missing_carrier_possession",
  "conflicting_possession_time",
  "coarse_possession_time",
  "negative_duration",
]);
export type ShipmentTimingExclusionReasonWire = z.infer<
  typeof shipmentTimingExclusionReasonSchema
>;

export const plotShipmentRowsInputSchema = z.object({
  dateFrom: plainDate,
  dateTo: plainDate,
  basis: shipmentTimingBasisSchema.default("order"),
  /** Carrier vendor shortcode, "__unknown_carrier__", or "__other__" (with excludeCarriers). */
  carrier: z.string().min(1).max(64).optional(),
  /** Named carrier shortcodes excluded when drilling into "__other__". */
  excludeCarriers: z.array(z.string().min(1).max(64)).max(20).optional(),
  inclusion: z.enum(["all", "eligible", "excluded"]).default("all"),
  exclusionReason: shipmentTimingExclusionReasonSchema.optional(),
  sortBy: z
    .enum(["date", "elapsed", "carrier", "merchant", "status"])
    .default("date"),
  sortDir: z.enum(["asc", "desc"]).default("desc"),
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(100).default(25),
});
export type PlotShipmentRowsInput = z.infer<typeof plotShipmentRowsInputSchema>;

export const plotShipmentRowSchema = z.object({
  shipmentId: z.string().min(1),
  shipmentName: z.string().min(1),
  cohortDate: plainDate,
  orderDate: plainDate.nullable(),
  purchaseId: z.string().nullable(),
  dispatchDate: plainDate.nullable(),
  dispatchSourceKind: z
    .enum(["vendor_shipped", "carrier_possession"])
    .nullable(),
  dispatchTimeBasis: z
    .enum(["stated_event", "notification_received", "legacy"])
    .nullable(),
  carrierScanAt: z.string().nullable(),
  carrierScanDate: plainDate.nullable(),
  deliveredAt: z.string().nullable(),
  deliveredDate: plainDate.nullable(),
  status: z.string().min(1),
  carrierId: z.string().nullable(),
  carrierName: z.string().min(1),
  carrierLogoUrl: z.string().nullable(),
  merchantId: z.string().nullable(),
  merchantName: z.string().nullable(),
  merchantLogoUrl: z.string().nullable(),
  merchantCount: z.number().int().nonnegative(),
  eligible: z.boolean(),
  elapsed: z.number().nullable(),
  exclusionReason: shipmentTimingExclusionReasonSchema.nullable(),
  legacyTimeBasis: z.boolean(),
});
export type PlotShipmentRow = z.infer<typeof plotShipmentRowSchema>;

export const plotShipmentRowsOutputSchema = z.object({
  basis: shipmentTimingBasisSchema,
  unit: z.enum(["days", "hours"]),
  dateFrom: plainDate,
  dateTo: plainDate,
  totalCohort: z.number().int().nonnegative(),
  eligibleCount: z.number().int().nonnegative(),
  excludedCount: z.number().int().nonnegative(),
  /** Incoming delivered packages with no usable delivery date, counted outside the dated dateFrom–dateTo window cohort. */
  undatedDeliveryCount: z.number().int().nonnegative().optional(),
  legacyTimeBasisCount: z.number().int().nonnegative(),
  p50: z.number().nullable(),
  p90: z.number().nullable(),
  exclusions: z.array(
    z.object({
      reason: shipmentTimingExclusionReasonSchema,
      count: z.number().int().nonnegative(),
    }),
  ),
  filteredTotal: z.number().int().nonnegative(),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  rows: z.array(plotShipmentRowSchema),
});
export type PlotShipmentRowsOutput = z.infer<
  typeof plotShipmentRowsOutputSchema
>;
