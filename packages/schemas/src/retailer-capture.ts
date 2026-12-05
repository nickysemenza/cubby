import { z } from "zod";

import { plainDate } from "./base-entity";
import {
  imageShortcode,
  productShortcode,
  projectShortcode,
  purchaseShortcode,
  runShortcode,
  vendorAccountShortcode,
  vendorShortcode,
} from "./identifier-fields";
import {
  extractedOrderDate,
  extractedPaymentEvidence,
  extractedPurchaseLine,
} from "./purchase-import";
import { shipmentEvidence } from "./shipment-evidence";
import { tradeSchema } from "./task-fields";
import { vendorOrderEvidence } from "./vendor-import-fields";

const retailerShortlistOrder = z.enum([
  "unitemized_amount",
  "open_count",
  "most_recent",
]);

export const retailerShortlistInput = z.strictObject({
  vendorIds: z.array(vendorShortcode).min(1).max(50).optional(),
  includeReceiptOnly: z.boolean().default(false),
  order: retailerShortlistOrder.default("unitemized_amount"),
  limit: z.number().int().min(1).max(50).default(20),
  ordersPerRetailer: z.number().int().min(1).max(25).default(10),
});
export type RetailerShortlistInput = z.infer<typeof retailerShortlistInput>;

const retailerShortlistPurchase = z.object({
  purchaseId: purchaseShortcode,
  purchaseDate: plainDate.nullable(),
  amount: z.number(),
  orderNumber: z.string().nullable(),
  description: z.string().nullable(),
  hasWorkItemGap: z.boolean(),
});

const retailerShortlistAccount = z.object({
  id: vendorAccountShortcode,
  memberName: z.string(),
});

const retailerShortlistRetailer = z.object({
  vendorId: vendorShortcode,
  vendorName: z.string(),
  website: z.string().nullable(),
  ordersListUrl: z.string().nullable(),
  orderEvidence: vendorOrderEvidence.nullable(),
  openPurchaseCount: z.number().int().nonnegative(),
  openTotalAmount: z.number(),
  oldestPurchaseDate: plainDate.nullable(),
  newestPurchaseDate: plainDate.nullable(),
  accounts: z.array(retailerShortlistAccount),
  purchases: z.array(retailerShortlistPurchase),
});

export const retailerShortlistOut = z.object({
  totalRetailers: z.number().int().nonnegative(),
  totalOpenPurchases: z.number().int().nonnegative(),
  totalOpenAmount: z.number(),
  retailers: z.array(retailerShortlistRetailer),
});
export type RetailerShortlistOut = z.infer<typeof retailerShortlistOut>;

const captureProductResolution = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("existing"),
    lineIndex: z.number().int().nonnegative(),
    productId: productShortcode,
  }),
  z.strictObject({
    kind: z.literal("new"),
    lineIndex: z.number().int().nonnegative(),
  }),
]);

const retailerCaptureOrderInput = z
  .strictObject({
    vendorId: vendorShortcode,
    vendorAccountId: vendorAccountShortcode.nullable().optional(),
    targetPurchaseId: purchaseShortcode.nullable().optional(),
    defaultTrade: tradeSchema.optional(),
    defaultProjectId: projectShortcode.optional(),
    source: z.strictObject({
      externalKey: z
        .string()
        .trim()
        .min(1)
        .max(512)
        .describe(
          "Stable identifier for this retailer order capture (for example `amazon:112-1234567-1234567`). Retrying the same source and payload is idempotent.",
        ),
      checksum: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional()
        .describe(
          "Optional SHA-256 hex digest of the captured source bytes; when omitted Cubby derives a deterministic canonical digest from the normalized capture payload.",
        ),
    }),
    orderId: z.string().trim().min(1).max(300).nullable().default(null),
    orderLocator: z.string().trim().min(1).max(128).optional(),
    orderedAt: extractedOrderDate.default(null),
    merchant: z.string().trim().min(1).max(300).nullable().optional(),
    currency: z.string().trim().length(3).default("USD"),
    printedGrandTotal: z.number().finite().nullable().optional(),
    lines: z.array(extractedPurchaseLine).min(1).max(500),
    payments: z.array(extractedPaymentEvidence).max(100).default([]),
    shipments: z.array(shipmentEvidence).max(50).optional(),
    primaryDocumentImageId: imageShortcode.nullable().default(null),
    screenshotImageId: imageShortcode.nullable().default(null),
    productResolutions: z.array(captureProductResolution).max(500).optional(),
  })
  .superRefine((value, context) => {
    const seen = new Set<number>();
    for (const resolution of value.productResolutions ?? []) {
      if (resolution.lineIndex >= value.lines.length) {
        context.addIssue({
          code: "custom",
          path: ["productResolutions"],
          message: `productResolutions lineIndex ${resolution.lineIndex} is out of bounds`,
        });
      }
      if (seen.has(resolution.lineIndex)) {
        context.addIssue({
          code: "custom",
          path: ["productResolutions"],
          message: `Duplicate productResolution for lineIndex ${resolution.lineIndex}`,
        });
      }
      seen.add(resolution.lineIndex);
    }
  });
export type RetailerCaptureOrderInput = z.infer<
  typeof retailerCaptureOrderInput
>;

export const ingestRetailerCaptureInput = z.strictObject({
  orders: z.array(retailerCaptureOrderInput).min(1).max(50),
  runId: runShortcode
    .optional()
    .describe(
      "Optional Run shortcode for batch provenance; direct captures do not require a Run.",
    ),
});
export type IngestRetailerCaptureInput = z.infer<
  typeof ingestRetailerCaptureInput
>;

const ingestRetailerCaptureItemOut = z.object({
  externalKey: z.string(),
  orderId: z.string().nullable(),
  checksum: z.string(),
  vendorId: vendorShortcode,
  targetPurchaseId: purchaseShortcode.nullable(),
  status: z.enum(["ingested", "replayed"]),
  recordedDecisionCount: z.number().int().nonnegative(),
  queuedScopeCount: z.number().int().nonnegative(),
});
export type IngestRetailerCaptureItemOut = z.infer<
  typeof ingestRetailerCaptureItemOut
>;

export const ingestRetailerCaptureOut = z.object({
  ingestedCount: z.number().int().nonnegative(),
  replayedCount: z.number().int().nonnegative(),
  recordedDecisionCount: z.number().int().nonnegative(),
  queuedScopes: z.number().int().nonnegative(),
  reconciledScopes: z.number().int().nonnegative(),
  ledgerChangesApplied: z.boolean(),
  items: z.array(ingestRetailerCaptureItemOut),
});
export type IngestRetailerCaptureOut = z.infer<typeof ingestRetailerCaptureOut>;
