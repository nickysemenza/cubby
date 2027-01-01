import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { z } from "zod";
import { costTypeSchema, expenseEconomicRoleSchema } from "./expense-fields";
import {
  financialTransactionShortcode,
  financialAccountShortcode,
  purchaseShortcode,
  expenseShortcode,
  vendorShortcode,
  spendingCategoryShortcode,
  ledgerTransferShortcode,
  emailShortcode,
  ledgerPartyShortcode,
} from "./identifiers";
import { shortcodeSchema, sha256HexSchema } from "./identifier-fields";
import { tradeSchema } from "./task-fields";
import { wholeCentAmount } from "./money";
import { financialTransactionAllocations } from "./financial-transaction-fields";
import {
  financialTransactionKind,
  financialTransactionStatus,
  financialTransactionSourceRef,
} from "./financial-transaction-fields";
import { plainDate } from "./project";
import { ledgerAttributions } from "./ledger-party-fields";
import { publicFieldResolutionSchema } from "./field-resolution";

/** Advice never bypasses planning; explicit commands and queue policy authorize execution. */
const financialSpendingAdvice = z.object({
  /** High-confidence classification of an escrow disbursement on a loan. */
  escrowDisbursement: z.boolean().optional(),
  vendorName: z.string().trim().min(1).nullable().default(null),
  vendorConfidence: z.enum(["low", "medium", "high"]).default("low"),
  counterparty: z
    .enum(["business", "person", "payment_processor", "unknown"])
    .default("unknown"),
});

/** The same evidence before and after a statement creates its transaction. */
const financialSpendingSource = z.object({
  accountId: financialAccountShortcode,
  kind: financialTransactionKind,
  status: financialTransactionStatus,
  amount: wholeCentAmount,
  transactionDate: plainDate.nullable(),
  postedDate: plainDate.nullable(),
  merchant: z.string().nullable(),
  rawDescription: z.string().nullable(),
  sourceRefs: z.array(financialTransactionSourceRef),
});
export const financialSpendingRequest = z.object({
  transactionId: financialTransactionShortcode.optional(),
  source: financialSpendingSource.optional(),
  advice: financialSpendingAdvice.nullable().default(null),
  /** Explicit reviewed choice; null chooses standalone, absence never rejects matches. */
  purchaseId: purchaseShortcode.nullable().optional(),
  vendorId: vendorShortcode.optional(),
  reviewedVendorName: z.string().trim().min(1).optional(),
  spendingCategoryId: spendingCategoryShortcode.optional(),
  /** Reviewed classification for a newly created aggregate; absence keeps source defaults. */
  costType: costTypeSchema.optional(),
  /** Creation-only reviewed intent; empty resets to defaults, null-party means unknown. */
  beneficiaries: ledgerAttributions.optional(),
  rejectedPurchaseIds: z.array(purchaseShortcode).default([]),
});
export const financialBookingInput = z.object({
  confirmsMerchant: z
    .boolean()
    .optional()
    .describe(
      "Set false when the Vendor was copied from statement-label inference rather than independently confirmed.",
    ),
  transactionId: financialTransactionShortcode,
  purchaseId: purchaseShortcode.nullable().default(null),
  vendorId: vendorShortcode.nullable().default(null),
  spendingCategoryId: spendingCategoryShortcode.nullable().default(null),
  costType: costTypeSchema.default("materials"),
  trade: tradeSchema.default("other"),
  economicRole: expenseEconomicRoleSchema.default("vendor"),
  purchaserId: ledgerPartyShortcode.nullable().default(null),
  beneficiaries: ledgerAttributions.optional(),
  /** Optional so stored receipts keep their exact parsed bytes. */
  rejectedPurchaseIds: z
    .array(purchaseShortcode)
    .max(50)
    .optional()
    .describe(
      "Open orders at this Vendor, named by a refusal, that this charge does not pay. Their absence never books beside one.",
    ),
});
export const financialBookingPreview = financialBookingInput.extend({
  purchaserSnapshot: z.string(),
  categoryOverride: spendingCategoryShortcode.nullable().default(null),
  /** Optional only so completed predecessor receipts keep their exact parsed bytes. */
  effectiveCategory: publicFieldResolutionSchema.optional(),
  candidateCategoryId: spendingCategoryShortcode.nullable().optional(),
  existingCategories: z
    .array(
      z.object({
        expenseId: expenseShortcode,
        resolution: publicFieldResolutionSchema,
      }),
    )
    .optional(),
  action: z.enum(["create_aggregate", "link_existing"]),
  accountName: z.string(),
  funderName: z.string().nullable().default(null),
  existingBookedAmount: wholeCentAmount,
  previouslySettledAmount: wholeCentAmount,
  remainingBookedAmount: wholeCentAmount,
  snapshot: z.string(),
  amount: wholeCentAmount,
  date: z.string(),
  name: z.string(),
  /** Orders without a total this charge may pay. While any is listed, commit refuses. */
  openOrders: z.array(purchaseShortcode).optional(),
});
export const financialBookingResult = z.object({
  purchaseId: purchaseShortcode,
  expenseId: expenseShortcode.nullable(),
  replayed: z.boolean(),
});
export type FinancialBookingInput = z.infer<typeof financialBookingInput>;
export type FinancialBookingPreview = z.infer<typeof financialBookingPreview>;

export const financialConvergenceInput = z.strictObject({
  transactionId: financialTransactionShortcode,
  emailId: emailShortcode.optional(),
  advice: financialSpendingAdvice.optional(),
});
export const financialConvergenceResult = withNativeMeta(
  z.discriminatedUnion("status", [
    z.object({
      status: z.enum(["applied", "already_recorded"]),
      purchaseId: purchaseShortcode,
      expenseId: expenseShortcode.nullable(),
    }),
    z.object({ status: z.literal("review_required"), reason: z.string() }),
  ]),
  { nativeRecord: true },
);
export type FinancialConvergenceInput = z.infer<
  typeof financialConvergenceInput
>;

export const financialSettlementAllocationInput = z.strictObject({
  transactionId: financialTransactionShortcode,
  priorAllocations: financialTransactionAllocations.describe(
    "Echo the current allocations from the transaction read, including confirmsMerchant. This is the expected state for the stale-write guard.",
  ),
  allocations: financialTransactionAllocations,
  acknowledgeConflicts: z
    .strictObject({ note: z.string().trim().min(1).max(2_000) })
    .optional()
    .describe(
      "Only after reviewing a refusal: allocate despite the charge's account conflicting with the order (another member's account, or one the order's payment evidence does not name). The note is recorded as the data exception on each conflicting Purchase.",
    ),
});
export type FinancialSettlementAllocationInput = z.infer<
  typeof financialSettlementAllocationInput
>;

export const financialBookingCorrectionInput = z.object({
  transactionId: financialTransactionShortcode,
  action: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("attach_reimbursement"),
      purchaseId: purchaseShortcode,
    }),
    z.object({
      kind: z.literal("convert_to_transfer"),
      transferId: ledgerTransferShortcode,
    }),
  ]),
});
export const financialBookingCorrectionPreview =
  financialBookingCorrectionInput.extend({
    snapshot: z.string(),
    amount: wholeCentAmount,
    targetName: z.string(),
    categoryId: spendingCategoryShortcode.nullable().default(null),
    categoryName: z.string().nullable().default(null),
    categoryEmoji: z.string().nullable().default(null),
    projectName: z.string().nullable().default(null),
    trade: tradeSchema.nullable().default(null),
    lines: z.array(
      z.object({
        expenseId: expenseShortcode,
        title: z.string(),
        amount: wholeCentAmount,
        notes: z.string().nullable().default(null),
      }),
    ),
  });
export const financialBookingCorrectionResult = z.object({
  transactionId: financialTransactionShortcode,
  purchaseId: purchaseShortcode.nullable(),
  transferId: ledgerTransferShortcode.nullable(),
  retiredExpenseIds: z.array(expenseShortcode),
});
export type FinancialBookingCorrectionInput = z.infer<
  typeof financialBookingCorrectionInput
>;
export type FinancialBookingCorrectionPreview = z.infer<
  typeof financialBookingCorrectionPreview
>;

/**
 * The most reviewed bookings one atomic batch commits. Each booking re-reads
 * its graph under the money lock, so the bound keeps one batch inside the
 * queued write budget (`QUEUED_WRITE_LIMITS`: 20 s per statement, 25 s per
 * transaction). Split larger submissions.
 */
export const FINANCIAL_BOOKING_BATCH_LIMIT = 25;

const bookingBatchItems = <T extends z.ZodType>(item: T) =>
  z
    .array(item)
    .min(1)
    .max(
      FINANCIAL_BOOKING_BATCH_LIMIT,
      `Submit at most ${FINANCIAL_BOOKING_BATCH_LIMIT} bookings per batch; split the rest into further batches.`,
    );

export const financialBookingBatchPreviewInput = z.strictObject({
  items: bookingBatchItems(financialBookingInput),
});
export type FinancialBookingBatchPreviewInput = z.infer<
  typeof financialBookingBatchPreviewInput
>;

export const financialBookingBatchPreview = z.object({
  /** True only when every item previewed; commit the previews unchanged. */
  ready: z.boolean(),
  items: z.array(
    z.discriminatedUnion("status", [
      z.object({
        status: z.literal("ready"),
        index: z.number().int().nonnegative(),
        transactionId: financialTransactionShortcode,
        preview: financialBookingPreview,
      }),
      z.object({
        status: z.literal("refused"),
        index: z.number().int().nonnegative(),
        transactionId: financialTransactionShortcode,
        reason: z.string(),
      }),
    ]),
  ),
});
export type FinancialBookingBatchPreview = z.infer<
  typeof financialBookingBatchPreview
>;

export const financialBookingBatchInput = z.strictObject({
  items: bookingBatchItems(financialBookingPreview),
});
export type FinancialBookingBatchInput = z.infer<
  typeof financialBookingBatchInput
>;

const moneyLockTimings = z.object({
  waitMs: z.number().nonnegative(),
  holdMs: z.number().nonnegative(),
});

const financialBookingBatchItemOutcome = z.enum([
  /** Written by this batch. */
  "booked",
  /** The identical reviewed booking was already recorded; nothing written. */
  "replayed",
  /** Its own check failed; the reason says what to re-review. */
  "refused",
  /** Valid, but undone because another item failed. */
  "rolled_back",
  /** Never reached because an earlier item failed. */
  "not_attempted",
]);

export const financialBookingBatchResult = z.object({
  /**
   * `committed`: every item booked or replayed. `refused`: a check failed
   * before any write. `rolled_back`: a write failed and every item was undone.
   */
  status: z.enum(["committed", "refused", "rolled_back"]),
  items: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      transactionId: financialTransactionShortcode,
      outcome: financialBookingBatchItemOutcome,
      purchaseId: purchaseShortcode.nullable(),
      expenseId: expenseShortcode.nullable(),
      reason: z.string().nullable(),
    }),
  ),
  /** Null when the batch was refused before it requested the lock. */
  lock: moneyLockTimings.nullable(),
});
export type FinancialBookingBatchResult = z.infer<
  typeof financialBookingBatchResult
>;

/**
 * The largest tip a pending→posted amount revision accepts, as a percentage of
 * the pending amount: `0 < delta × 100 ≤ 35 × pending` in minor units.
 */
export const AMOUNT_REVISION_TIP_CEILING_PERCENT = 35;

export const financialAmountRevisionInput = z.strictObject({
  transactionId: financialTransactionShortcode,
});
export type FinancialAmountRevisionInput = z.infer<
  typeof financialAmountRevisionInput
>;

const amountRevisionEvidence = z.discriminatedUnion("kind", [
  z.object({
    /** A ready retained receipt bound to the Purchase prints this tip and total. */
    kind: z.literal("receipt"),
    /** The retained receipt's content checksum; receipts carry no public shortcode. */
    receiptChecksum: z.string(),
    tipAmount: wholeCentAmount,
    printedGrandTotal: wholeCentAmount,
  }),
  z.object({
    /** The Purchase's itemized tip lines already total the delta. */
    kind: z.literal("tip_lines"),
    expenseIds: z.array(expenseShortcode).min(1),
    tipAmount: wholeCentAmount,
  }),
]);

export const financialAmountRevisionPreview =
  financialAmountRevisionInput.extend({
    /** The provider occurrence whose pending observation the transaction accepted. */
    occurrenceId: shortcodeSchema("sourceTransactionRecord"),
    pendingObservationId: shortcodeSchema("sourceTransactionRecord"),
    postedObservationId: shortcodeSchema("sourceTransactionRecord"),
    purchaseId: purchaseShortcode,
    originalAmount: wholeCentAmount,
    revisedAmount: wholeCentAmount,
    delta: wholeCentAmount,
    evidence: amountRevisionEvidence,
    /** `create` adds one tip Expense for the delta; `existing` writes no Expense. */
    tipLine: z.enum(["create", "existing"]),
    snapshot: z.string(),
  });
export type FinancialAmountRevisionPreview = z.infer<
  typeof financialAmountRevisionPreview
>;

export const financialAmountRevisionResult = z.object({
  /** The digest naming one applied revision; Undo names it. */
  revision: sha256HexSchema,
  transactionId: financialTransactionShortcode,
  originalAmount: wholeCentAmount,
  revisedAmount: wholeCentAmount,
  tipExpenseId: expenseShortcode.nullable(),
  replayed: z.boolean(),
});
export type FinancialAmountRevisionResult = z.infer<
  typeof financialAmountRevisionResult
>;

export const financialAmountRevisionUndoInput = z.strictObject({
  transactionId: financialTransactionShortcode,
  revision: sha256HexSchema,
});
export type FinancialAmountRevisionUndoInput = z.infer<
  typeof financialAmountRevisionUndoInput
>;

export const financialAmountRevisionUndoResult = z.object({
  revision: sha256HexSchema,
  transactionId: financialTransactionShortcode,
  restoredAmount: wholeCentAmount,
  retiredExpenseIds: z.array(expenseShortcode),
  replayed: z.boolean(),
});
export type FinancialAmountRevisionUndoResult = z.infer<
  typeof financialAmountRevisionUndoResult
>;

/** The Expense one split replaced; its parts are named by the split's receipt. */
export const expenseSplitUndoInput = z.strictObject({
  expenseId: expenseShortcode.describe(
    "The original Expense that was split, not one of its parts.",
  ),
  splitId: z.uuid().describe("The split, as returned when it was made."),
});
export type ExpenseSplitUndoInput = z.infer<typeof expenseSplitUndoInput>;

export const expenseSplitUndoResult = z.object({
  expenseId: expenseShortcode,
  removedPartIds: z.array(expenseShortcode),
  replayed: z.boolean(),
});

export const duplicateFoldReceiptInput = z.strictObject({
  purchaseId: purchaseShortcode,
});

export const duplicateFoldReceipt = z.strictObject({
  reconcileId: z.uuid().nullable(),
});

const reconcileReceiptId = z
  .uuid()
  .describe(
    "The charge fold's reconcileId from finance_read.duplicate_fold_receipt.",
  );

export const purchaseSeparationPreviewInput = z.union([
  z.strictObject({
    purchaseId: purchaseShortcode,
    receiptId: z.uuid().describe("The purchase merge's write receipt UUID."),
  }),
  z.strictObject({
    purchaseId: purchaseShortcode,
    reconcileId: reconcileReceiptId,
  }),
]);
export type PurchaseSeparationPreviewInput = z.infer<
  typeof purchaseSeparationPreviewInput
>;

export const purchaseSeparationExpectedState = z
  .string()
  .min(1)
  .describe(
    "Opaque state from preview_purchase_separation for this Purchase and receipt. Required when separating Purchases.",
  );

const signedMinorUnits = z.string().regex(/^-?\d+$/u);
export const purchaseSeparationPreview = z.strictObject({
  beforeMinor: signedMinorUnits.describe(
    "Current signed Expense spend in USD cents.",
  ),
  afterMinor: signedMinorUnits.describe(
    "Signed Expense spend in USD cents after separation.",
  ),
  expectedState: purchaseSeparationExpectedState,
});

/** One fold of duplicate bank bookings into their order, named by its receipt. */
export const duplicateFoldUndoInput = z.strictObject({
  purchaseId: purchaseShortcode,
  reconcileId: reconcileReceiptId,
  expectedState: purchaseSeparationExpectedState.optional(),
});
export type DuplicateFoldUndoInput = z.infer<typeof duplicateFoldUndoInput>;

export const duplicateFoldUndoResult = z.object({
  purchaseId: purchaseShortcode,
  restoredPurchaseIds: z.array(purchaseShortcode),
  replayed: z.boolean(),
});
