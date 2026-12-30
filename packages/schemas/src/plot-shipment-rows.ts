import { z } from "zod";

import { plainDate } from "./base-entity";
import { plotInputPlainDate } from "./plot-primitives";
import { vendorShortcode } from "./identifiers";
import { sortDirection } from "./pagination";

const shipmentTimingBasisSchema = z.enum(["order", "notice", "carrier"]);

const shipmentTimingExclusionReasonSchema = z.enum([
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
export type ShipmentTimingExclusionReason = z.infer<
  typeof shipmentTimingExclusionReasonSchema
>;

/** Carriers folded out of the ranked list; needs `excludeCarriers` as proof. */
export const OTHER_CARRIER_KEY = "__other__";
/** Packages with no carrier recorded. */
export const UNKNOWN_CARRIER_KEY = "__unknown_carrier__";

const isNamedCarrier = (key: string) => vendorShortcode.safeParse(key).success;

export const plotShipmentRowsInputSchema = z
  .object({
    dateFrom: plotInputPlainDate,
    dateTo: plotInputPlainDate,
    basis: shipmentTimingBasisSchema.default("order"),
    /** Carrier vendor shortcode, "__unknown_carrier__", or "__other__" (with excludeCarriers). */
    carrier: z
      .string()
      .min(1)
      .max(64)
      .refine(
        (key) =>
          key === UNKNOWN_CARRIER_KEY ||
          key === OTHER_CARRIER_KEY ||
          isNamedCarrier(key),
        "Expected a carrier's vendor shortcode, __unknown_carrier__, or __other__.",
      )
      .optional(),
    /** Named carrier shortcodes excluded when drilling into "__other__". */
    excludeCarriers: z
      .array(
        z
          .string()
          .min(1)
          .max(64)
          .refine(
            isNamedCarrier,
            "excludeCarriers must contain named carrier keys, not synthetic buckets.",
          ),
      )
      .max(20)
      .optional(),
    inclusion: z.enum(["all", "eligible", "excluded"]).default("all"),
    exclusionReason: shipmentTimingExclusionReasonSchema.optional(),
    sortBy: z
      .enum(["date", "elapsed", "carrier", "merchant", "status"])
      .default("date"),
    sortDir: sortDirection.default("desc"),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(1).max(100).default(25),
  })
  .superRefine((input, ctx) => {
    const excluded = input.excludeCarriers;
    if (input.carrier === OTHER_CARRIER_KEY) {
      if (!excluded?.length) {
        ctx.addIssue({
          code: "custom",
          path: ["excludeCarriers"],
          message:
            "excludeCarriers is required to prove Other carrier complement membership.",
        });
      }
      return;
    }

    if (excluded?.length) {
      ctx.addIssue({
        code: "custom",
        path: ["excludeCarriers"],
        message: 'excludeCarriers is only valid when carrier is "__other__".',
      });
    }
  });
export type PlotShipmentRowsInput = z.infer<typeof plotShipmentRowsInputSchema>;

const plotShipmentRowSchema = z.object({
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
