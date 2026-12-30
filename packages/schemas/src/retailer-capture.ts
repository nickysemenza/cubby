import { z } from "zod";

import { qualityCounts, dataQualityStatus } from "./data-quality-shape";
import { plainDate } from "./base-entity";
import { externalIdKind, externalIdSource } from "./external-id";
import { normalizedCurrencyCode } from "./money";
import {
  financialTransactionShortcode,
  imageShortcode,
  outingShortcode,
  productShortcode,
  projectShortcode,
  purchaseShortcode,
  runShortcode,
  vendorAccountShortcode,
  vendorShortcode,
  sha256HexSchema,
} from "./identifier-fields";
import {
  extractedOrderDate,
  extractedPaymentEvidence,
  extractedPurchaseLine,
  extractedStoredValueRefund,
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
  lane: z.enum(["laptop", "engineering", "unassigned"]).optional(),
  offset: z.int().nonnegative().optional(),
  order: retailerShortlistOrder.default("unitemized_amount"),
  limit: z.number().int().min(1).max(50).default(20),
  orderOffset: z.int().nonnegative().optional(),
  ordersPerRetailer: z.number().int().min(1).max(25).default(10),
});
export type RetailerShortlistInput = z.infer<typeof retailerShortlistInput>;

const retailerShortlistPurchase = z.object({
  purchaseId: purchaseShortcode,
  purchaseDate: plainDate.nullable(),
  amount: z.number(),
  orderNumber: z.string().nullable(),
  description: z.string().nullable(),
  lastAttemptAt: z.iso.datetime().nullable(),
  source: z.string().nullable(),
  quality: z.object({ ...qualityCounts, status: dataQualityStatus }).nullable(),
  blocker: z.enum([
    "account_unresolved",
    "review_extraction",
    "pending_reconciliation",
    "needs_order_history",
    "needs_export",
    "needs_receipt",
    "no_attempt",
  ]),
  evidence: z.string(),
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
  account: retailerShortlistAccount.nullable(),
  purchases: z.array(retailerShortlistPurchase),
});

export const retailerShortlistOut = z.object({
  totalRetailers: z.number().int().nonnegative(),
  totalSessions: z.number().int().nonnegative(),
  totalOpenPurchases: z.number().int().nonnegative(),
  totalOpenAmount: z.number(),
  retailers: z.array(retailerShortlistRetailer),
});
export type RetailerShortlistOut = z.infer<typeof retailerShortlistOut>;

export const captureProductResolution = z.discriminatedUnion("kind", [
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
    defaultOutingId: outingShortcode.optional(),
    source: z.strictObject({
      externalKey: z
        .string()
        .trim()
        .min(1)
        .max(512)
        .describe(
          "Stable identifier for this retailer order capture (for example `amazon:112-1234567-1234567`). Retrying the same source and payload is idempotent.",
        ),
      checksum: sha256HexSchema
        .optional()
        .describe(
          "Optional SHA-256 hex digest of the captured source bytes; when omitted Cubby derives a deterministic canonical digest from the normalized capture payload.",
        ),
    }),
    orderId: z.string().trim().min(1).max(300).nullable().default(null),
    orderLocator: z.string().trim().min(1).max(128).optional(),
    orderedAt: extractedOrderDate.default(null),
    merchant: z.string().trim().min(1).max(300).nullable().optional(),
    currency: normalizedCurrencyCode.default("USD"),
    printedGrandTotal: z.number().nullable().optional(),
    lines: z.array(extractedPurchaseLine).min(1).max(500),
    payments: z.array(extractedPaymentEvidence).max(100).default([]),
    storedValueRefunds: z
      .array(extractedStoredValueRefund)
      .max(50)
      .optional()
      .describe(
        "Completed refunds the receipt prints as credited to stored value (a gift card balance). Recorded on the observation; never a card payment.",
      ),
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
  /**
   * `needs_review`: the observation is stored, but its extraction did not
   * conserve (for example lines that do not sum to the printed total), so it
   * waits for review instead of settling.
   */
  extractionStatus: z.enum(["ok", "needs_review"]),
  /** The extraction's review reason, such as `sum_mismatch`; null when ok. */
  extractionReason: z.string().nullable(),
  recordedDecisionCount: z.number().int().nonnegative(),
  settlementStatus: z
    .enum([
      "settled",
      "already_settled",
      "waiting",
      "conflict",
      "failed",
      "needs_review",
      "held",
    ])
    .describe(
      "settled: this call booked the order. already_settled: an earlier one did. waiting or conflict: the order needs other evidence or a member. failed: booking rolled back and the evidence stayed; send the same capture again. needs_review: see extractionReason. held: a member must release it.",
    ),
  /** Why the order is not settled; null once it is. */
  settlementReason: z.string().nullable(),
  /** The Purchase this capture is booked on. */
  purchaseId: purchaseShortcode.nullable(),
});
export type IngestRetailerCaptureItemOut = z.infer<
  typeof ingestRetailerCaptureItemOut
>;

export const ingestRetailerCaptureOut = z.object({
  ingestedCount: z.number().int().nonnegative(),
  replayedCount: z.number().int().nonnegative(),
  recordedDecisionCount: z.number().int().nonnegative(),
  items: z.array(ingestRetailerCaptureItemOut),
});
export type IngestRetailerCaptureOut = z.infer<typeof ingestRetailerCaptureOut>;

const retailerPreviewLineInput = z.strictObject({
  title: z.string().trim().min(1).max(500),
  brandName: z.string().trim().min(1).max(200).optional(),
  amount: z.number().nullable().optional(),
  quantity: z.number().positive().nullable().optional(),
  externalIds: z
    .array(
      z.strictObject({
        source: externalIdSource,
        kind: externalIdKind.optional(),
        externalId: z.string().trim().min(1),
      }),
    )
    .max(10)
    .optional(),
});

const retailerPreviewOrderInput = z.strictObject({
  vendorId: vendorShortcode,
  vendorAccountId: vendorAccountShortcode.nullable().optional(),
  orderId: z.string().trim().min(1).max(300).nullable().optional(),
  externalKey: z.string().trim().min(1).max(512).optional(),
  orderedAt: plainDate.nullable().optional(),
  totalAmount: z.number().nullable().optional(),
  targetPurchaseId: purchaseShortcode.nullable().optional(),
  lines: z.array(retailerPreviewLineInput).max(100).optional(),
});

/** Maximum retailer orders accepted in one bulk preview read. */
export const RETAILER_PREVIEW_MAX_ORDERS = 100;

/** Set-based bulk preview across multiple retailer orders in one read. */
export const retailerPreviewInput = z.strictObject({
  orders: z
    .array(retailerPreviewOrderInput)
    .min(1)
    .max(RETAILER_PREVIEW_MAX_ORDERS),
  dateWindowDays: z.number().int().min(0).max(30).default(7),
});
export type RetailerPreviewInput = z.infer<typeof retailerPreviewInput>;

const retailerPreviewUnknownReason = z.enum([
  "missing_order_id",
  "missing_date",
  "missing_total",
  "vendor_account_mismatch",
  "multiple_purchase_candidates",
  "no_payment_candidate",
]);

const retailerPreviewPurchaseCandidate = z.object({
  purchaseId: purchaseShortcode,
  orderId: z.string().nullable(),
  date: plainDate.nullable(),
  amount: z.number(),
  itemized: z.boolean(),
  lifecycleDisposition: z.string().nullable(),
  matchBasis: z.enum(["target", "order_id", "date_amount"]),
});

const retailerPreviewPaymentCandidate = z.object({
  transactionId: financialTransactionShortcode,
  date: plainDate.nullable(),
  amount: z.number(),
  merchant: z.string().nullable(),
  matchBasis: z.enum(["linked_purchase", "date_amount"]),
});

const retailerPreviewLineMatch = z.object({
  lineIndex: z.number().int().nonnegative(),
  dedupKey: z.string(),
  exactProductId: productShortcode.nullable(),
  candidateCount: z.number().int().nonnegative(),
});

const retailerPreviewOrderOut = z.object({
  index: z.number().int().nonnegative(),
  vendorId: vendorShortcode,
  vendorName: z.string(),
  orderId: z.string().nullable(),
  externalKey: z.string().nullable(),
  status: z.enum([
    "already_captured",
    "matched_purchase",
    "matched_payment_candidate",
    "new_order",
    "ambiguous",
    "unknown",
  ]),
  unknownReasons: z.array(retailerPreviewUnknownReason),
  existingObservation: z
    .object({
      externalKey: z.string(),
      checksum: z.string(),
      observedAt: z.iso.datetime(),
    })
    .nullable(),
  purchaseCandidates: z.array(retailerPreviewPurchaseCandidate),
  paymentCandidates: z.array(retailerPreviewPaymentCandidate),
  lineMatches: z.array(retailerPreviewLineMatch),
});

const retailerPreviewDistinctCandidate = z.object({
  dedupKey: z.string(),
  name: z.string(),
  exactProductIds: z.array(productShortcode),
  candidateIds: z.array(productShortcode),
});

export const retailerPreviewOut = z.object({
  summary: z.object({
    totalOrders: z.number().int().nonnegative(),
    alreadyCaptured: z.number().int().nonnegative(),
    matchedPurchase: z.number().int().nonnegative(),
    matchedPaymentOnly: z.number().int().nonnegative(),
    newOrders: z.number().int().nonnegative(),
    ambiguous: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
    totalLines: z.number().int().nonnegative(),
    distinctLines: z.number().int().nonnegative(),
  }),
  orders: z.array(retailerPreviewOrderOut),
  distinctProductCandidates: z.array(retailerPreviewDistinctCandidate),
});
export type RetailerPreviewOut = z.infer<typeof retailerPreviewOut>;

/** Compact capture-to-settlement convergence readback keyed by Run or capture externalKeys. */
export const captureConvergenceInput = z
  .strictObject({
    runId: runShortcode.optional(),
    externalKeys: z
      .array(z.string().trim().min(1).max(512))
      .min(1)
      .max(100)
      .optional(),
    vendorId: vendorShortcode.optional(),
    includeItems: z.boolean().default(false),
  })
  .refine(
    (value) => Boolean(value.runId || value.externalKeys?.length),
    "Provide runId or externalKeys.",
  );
export type CaptureConvergenceInput = z.infer<typeof captureConvergenceInput>;

const captureConvergenceItemOut = z.object({
  externalKey: z.string(),
  orderId: z.string().nullable(),
  checksum: z.string(),
  status: z.enum([
    "pending_reconcile",
    "materialized_unsettled",
    "converged_settled",
    "cancelled_zero_net",
    "needs_review",
  ]),
  purchaseId: purchaseShortcode.nullable(),
  lifecycleDisposition: z.string().nullable(),
  itemized: z.boolean(),
  itemLines: z.number().int().nonnegative(),
  linkedProductLines: z.number().int().nonnegative(),
  identifiedLines: z.number().int().nonnegative(),
  paymentSettled: z.boolean(),
  expenseCount: z.number().int().nonnegative(),
  netSpend: z.number(),
  settledAmount: z.number(),
  openGapCount: z.number().int().nonnegative(),
  reasons: z.array(z.string()),
});
export type CaptureConvergenceItemOut = z.infer<
  typeof captureConvergenceItemOut
>;

export const captureConvergenceOut = z.object({
  runId: runShortcode.nullable(),
  totals: z.object({
    captured: z.number().int().nonnegative(),
    pendingReconcile: z.number().int().nonnegative(),
    materialized: z.number().int().nonnegative(),
    itemized: z.number().int().nonnegative(),
    settled: z.number().int().nonnegative(),
    cancelledZeroNet: z.number().int().nonnegative(),
    unresolved: z.number().int().nonnegative(),
  }),
  converged: z.boolean(),
  unresolvedExternalKeys: z.array(z.string()),
  items: z.array(captureConvergenceItemOut).optional(),
});
export type CaptureConvergenceOut = z.infer<typeof captureConvergenceOut>;
