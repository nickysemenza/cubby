import { expenseFieldEnvelopeSchemas } from "./generated/entity-field-envelopes.expense.gen";
const expenseOut = expenseFieldEnvelopeSchemas.output;
import {
  expenseFieldEnvelopeFields,
  expensePublicReadFields,
} from "./generated/entity-field-envelope-fields.expense.gen";
import { withFieldEnvelopes } from "./field-envelope";
import { productDisplayFactsState } from "./product-read-fields";
import {
  productFieldEnvelopeFields,
  productPublicReadFields,
} from "./generated/entity-field-envelope-fields.product.gen";
import {
  cents,
  currencyMinorDigits,
  dollars,
} from "@cubby/schemas/values/money";
import { z } from "zod";
import { reportBlock } from "./entity-report";
import { emailAtChecksum, receiptNumberPreview } from "./email-actions";
import { dateTime } from "./codec";
import {
  purchaseExpenseStatus,
  purchaseReconciliation,
  purchaseDocumentKind,
} from "./purchase-fields";
export {
  purchaseExpenseStatus,
  purchaseReconciliation,
  purchaseDocumentKind,
  purchaseDocumentKindValues,
} from "./purchase-fields";
import { productMovementKind } from "./product-movement-kind";
import {
  financialTransactionOut,
  SETTLEMENT_CANDIDATE_LIMIT,
} from "./financial-transaction";
import type { GeneratedEntitySortField } from "./generated/entity-sort.gen";
import { generatedPurchaseFieldSchemas } from "./generated/entity-field-schemas.purchase.gen";
import { uniqueBy } from "./base-entity";
import {
  expenseShortcode,
  vendorAccountShortcode,
  financialAccountShortcode,
  financialTransactionShortcode,
  imageShortcode,
  ledgerPartyShortcode,
  outingShortcode,
  productShortcode,
  projectShortcode,
  purchaseShortcode,
  spendingCategoryShortcode,
} from "./identifiers";
import { ledgerAttributionInput } from "./ledger-party-fields";
import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "./expense-line-kind";
import { createPaginatedResponseSchema } from "./pagination";
import {
  foreignCurrencyCode,
  money,
  moneyNullable,
  wholeCentAmount,
} from "./money";
import {
  costTypeSchema,
  PRODUCT_QUANTITY_DESCRIPTION,
  tradeSchema,
} from "./project";
import { purchaseFilterFields as purchaseBaseFilterFields } from "./generated/entity-contracts.purchase.gen";
import { purchaseFieldEnvelopeSchemas } from "./generated/entity-field-envelopes.purchase.gen";
const purchaseOut = purchaseFieldEnvelopeSchemas.output;

/**
 * The purchase read shape is exactly the declaration's read projection —
 * every computed field (vendor join, order URL, expense rollups,
 * reconciliation, documents) is declared there with its constraints.
 */

export const splitExpenseOut = z.array(expenseOut);

/** One allocation row as typed: the Purchase code (blank until chosen) and a dollar amount. */
export const settlementAllocationDraft = z.object({
  purchaseId: z.string(),
  amount: z.string(),
});
export type SettlementAllocationDraft = z.infer<
  typeof settlementAllocationDraft
>;

export const purchaseSettlementAllocationCheckInput = z.object({
  transactionId: financialTransactionShortcode,
  allocations: z.array(settlementAllocationDraft).max(50),
});
export const purchaseSettlementAllocationCheckOut = z.object({
  /** The rows to save as `financialTransaction.update` allocations; null while they cannot be. */
  allocations: z
    .array(z.object({ purchaseId: purchaseShortcode, amount: z.number() }))
    .nullable(),
  /** Dollars the valid rows add up to. */
  allocatedTotal: z.number(),
  /** Dollars still to allocate; negative when over-allocated. */
  remaining: z.number(),
  /** Why the rows cannot be saved yet; null when they can. */
  reason: z.string().nullable(),
});

export const settlementConflictKind = z.enum(["party", "tender"]);
export type SettlementConflictKind = z.infer<typeof settlementConflictKind>;

export const purchaseSettlementCandidatesInput = z.object({
  purchaseId: purchaseShortcode,
});

export const purchaseSettlementCandidate = z.object({
  transaction: financialTransactionOut,
  days: z.number().int().min(0).max(45),
  merchantMatches: z.boolean(),
  /** A purchase charge equal to the stated total (or its unallocated residual) to the cent. */
  exactAmount: z.boolean(),
  /** One cent off the stated total: a candidate, never an exact match. */
  nearAmount: z.boolean(),
  /** For an unsettled foreign-currency purchase, within the ±6% FX tolerance band of the estimated USD total. */
  fxBandMatch: z.boolean().default(false),
  /**
   * Why this charge's account cannot settle the order (another member's
   * account, or not one the order's payment evidence names). Ranked last;
   * saving it requires an acknowledged allocation.
   */
  conflicts: z.array(settlementConflictKind),
  title: z.string(),
  /** The description under the title, already worded. */
  lines: z.array(z.string()),
  /**
   * The rows to start allocating this entry from: this order up to its stated total, the
   * remainder (blank Purchase) for another. A draft, not a settlement.
   */
  proposedAllocations: z.array(settlementAllocationDraft),
});

export const purchaseSettlementCandidatesOut = z.object({
  advisory: z
    .literal(true)
    .describe(
      "Suggestions only: reading candidates does not allocate settlement evidence or change the Expense ledger. Review and explicitly save allocations separately.",
    ),
  /** Why there is nothing to review, or why the list is empty; null when there are candidates. */
  message: z.string().nullable(),
  candidates: z
    .array(purchaseSettlementCandidate)
    .max(SETTLEMENT_CANDIDATE_LIMIT),
  /**
   * The candidates tied at the top deterministic rank, or empty unless two or
   * more are tied. Explanation metadata; model availability uses the full set.
   */
  tiedTransactionIds: z.array(financialTransactionShortcode),
  /** What to say before a suggestion is asked for; null when none is offered. */
  suggestHint: z.string().nullable(),
});

type SettlementRankFlags = {
  exactAmount: boolean;
  nearAmount: boolean;
  fxBandMatch?: boolean;
  merchantMatches: boolean;
  conflicts: readonly SettlementConflictKind[];
};

/** The repository ranks candidates by conflict, exact total, one-cent near
 * miss, FX-band match, and merchant match in that order before comparing days. */
function settlementTier(candidate: SettlementRankFlags): number {
  return (
    (candidate.conflicts.length > 0 ? -8 : 0) +
    (candidate.exactAmount
      ? 6
      : candidate.nearAmount
        ? 4
        : candidate.fxBandMatch
          ? 2
          : 0) +
    (candidate.merchantMatches ? 1 : 0)
  );
}

/**
 * The candidates tied at the top deterministic tier, or `[]` unless two or
 * more are tied. Days-apart only breaks ties inside the repo ordering, so it
 * does not separate a tier: a person has no better reason to prefer the
 * nearer of two equally plausible charges. This describes deterministic rank;
 * the advisory model can compare the entire bounded candidate set.
 */
export function tiedTopSettlementCandidates<T extends SettlementRankFlags>(
  candidates: readonly T[],
): T[] {
  const top = Math.max(-Infinity, ...candidates.map(settlementTier));
  const tied = candidates.filter((c) => settlementTier(c) === top);
  return tied.length >= 2 ? tied : [];
}

export const purchaseSettlementSuggestInput = z.object({
  purchaseId: purchaseShortcode,
});

export const purchaseSettlementSuggestOut = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("not_ambiguous"),
    // `note` throughout: what to tell the person, already worded.
    note: z.string(),
  }),
  z.object({
    status: z.literal("unavailable"),
    error: z.string().describe("Raw diagnostic from the failed model call."),
    note: z.string(),
  }),
  z.object({
    status: z.literal("ranked"),
    advisory: z
      .literal(true)
      .describe(
        "An advisory ranking over the bounded candidate set; it never allocates settlement evidence.",
      ),
    selectedTransactionId: financialTransactionShortcode
      .nullable()
      .describe("The model's pick, or null when it judged none a fit."),
    ranked: z
      .array(
        z.object({
          transactionId: financialTransactionShortcode,
          probability: z.number().min(0).max(1),
          // The label to show on the candidate (`Suggested · 72%`).
          badge: z.string(),
        }),
      )
      .max(SETTLEMENT_CANDIDATE_LIMIT),
    // Every bounded candidate in the suggested display order.
    displayOrder: z.array(financialTransactionShortcode),
    note: z.string(),
  }),
]);
export type PurchaseSettlementCandidatesOut = z.infer<
  typeof purchaseSettlementCandidatesOut
>;
export type PurchaseSettlementSuggestOut = z.infer<
  typeof purchaseSettlementSuggestOut
>;

/**
 * A partial update makes every create field optional. `removeImageIds` /
 * `imageOrder` are update-only — you can't reorder or detach a document on a
 * purchase that doesn't exist yet — so they come in through `extend`, exactly as
 * `productUpdateData` does.
 */
export const purchaseUpdateData = z.object({
  ...generatedPurchaseFieldSchemas.update,
  cancellationOffsets: z
    .array(
      z.strictObject({
        originalId: expenseShortcode,
        reversalId: expenseShortcode,
      }),
    )
    .min(1)
    .max(500)
    .optional()
    .describe(
      "When marking an active order cancelled, identify its original lines and their exact signed reversals on the same purchase. Names are ignored.",
    ),
  lineReferenceCorrection: z
    .strictObject({
      vendorAccountId: vendorAccountShortcode,
      lines: z
        .array(
          z.strictObject({
            lineIndex: z.number().int().nonnegative(),
            expenseId: expenseShortcode,
            name: z.string().min(1),
            amount: wholeCentAmount,
            missingShares: z.number().int().nonnegative(),
          }),
        )
        .min(1)
        .max(500),
      undoEntryKey: z.string().min(1).max(256).optional(),
    })
    .optional()
    .describe(
      "Direct member only. Submit alone to resolve simultaneous automated links and clears against one accepted order. Use zero-based source positions and exact current Expenses. Repeat with the audit entryKey as undoEntryKey to restore prior references.",
    ),
  lineCostCorrection: z
    .strictObject({
      vendorAccountId: vendorAccountShortcode,
      orderId: z.string().min(1),
      lines: z
        .array(
          z.strictObject({
            expenseId: expenseShortcode,
            name: z.string().min(1),
            from: wholeCentAmount,
            to: wholeCentAmount,
          }),
        )
        .min(2)
        .max(500),
      undoEntryKey: z.string().min(1).max(256).optional(),
    })
    .optional()
    .describe(
      "Direct member only. Submit alone to correct reviewed item amounts on one order. Charges and refunds must each keep their total. To undo, resend the original lines with the lineCostCorrection audit entryKey as undoEntryKey.",
    ),
  receiptNumber: receiptNumberPreview
    .extend({
      undoEntryKey: z.string().min(1).max(256).optional(),
    })
    .optional()
    .describe(
      "Direct member only. Send the receiptNumber preview from run_read.repair_context alone to fill a blank order ID from one accepted, indexed Email receipt for this account. To undo, repeat the same evidence with the receiptNumber audit entryKey as undoEntryKey. Changed evidence blocks undo.",
    ),
  undoCancellation: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      "Pass the audit entryKey for a manual cancellation to restore its prior lifecycle and stated total and remove its pair links. Send this field by itself. The expense lines are preserved, and changed evidence blocks the undo.",
    ),
  // Public `IMG-` codes — these name documents `get_purchase`/`getPurchaseByID`
  // already handed back through `PurchaseOut.images[].id`, so a client passes
  // one straight back. The repo resolves it to a uuid before it reaches the
  // `PurchaseImage` join table.
  removeImageIds: z
    .array(imageShortcode)
    .optional()
    .describe(
      "Document ids to detach. Detaching DELETES the stored file when nothing else references it — there is no restore, and the id will not resolve again.",
    ),
  imageOrder: z
    .array(imageShortcode)
    .optional()
    .describe("existing document ids in display order"),
});
export type PurchaseUpdateData = z.infer<typeof purchaseUpdateData>;
export const purchaseUpdateInput = z.object({
  id: purchaseShortcode,
  data: purchaseUpdateData,
});
export type PurchaseUpdateInput = z.infer<typeof purchaseUpdateInput>;

export type PurchaseExpenseStatus = z.infer<typeof purchaseExpenseStatus>;

export type PurchaseReconciliation = z.infer<typeof purchaseReconciliation>;

export type PurchaseDocumentKind = z.infer<typeof purchaseDocumentKind>;

export const primaryPurchaseDocumentKinds = [
  "order_confirmation",
  "invoice",
  "receipt",
] as const satisfies readonly PurchaseDocumentKind[];

/** The settlement-mismatch gap, the one state its filter selects. */
export const purchaseFinancialReconciliation = z.enum(["mismatch"]);

export const purchaseFilterFields = purchaseBaseFilterFields;
export const purchaseFiltersSchema = z.object(purchaseFilterFields);
export type PurchaseFilters = z.infer<typeof purchaseFiltersSchema>;

export type PurchaseSortField = GeneratedEntitySortField<"purchase">;

export const purchaseListResponse = createPaginatedResponseSchema(purchaseOut);
export type PurchaseListResponse = z.infer<typeof purchaseListResponse>;

export const reclassifyPurchaseDocumentInput = z.object({
  purchaseId: purchaseShortcode,
  // Public `IMG-` code, as returned by `PurchaseOut.images[].id` — resolved to
  // a uuid in the repo before it's compared against `PurchaseImage.imageId`.
  imageId: imageShortcode,
  documentKind: purchaseDocumentKind,
});
export type ReclassifyPurchaseDocumentInput = z.infer<
  typeof reclassifyPurchaseDocumentInput
>;

/**
 * `sum(expenses)` vs `statedTotal`, as a **soft** flag. Nothing rejects a write
 * and nothing back-computes a cost from it — mismatch is often correct.
 * `"unknown"` when no `statedTotal` has been recorded.
 */
/**
 * Dollars of slack tolerated before `statedTotal` reads as a mismatch.
 *
 * Its reconciliation twin on the ledger side is `HOUSE_TAX_RATE` in ./project,
 * which lives there rather than here because this module imports from that one.
 */
export const RECONCILIATION_TOLERANCE = 0.01;

/**
 * Minor units of slack a source-currency total tolerates: none for a
 * zero-decimal currency (JPY), one minor unit otherwise.
 */
export const sourceReconciliationToleranceMinor = (currency: string): number =>
  currencyMinorDigits(currency) === 0 ? 0 : 1;

export type PurchasePaperworkInput = {
  statedTotal: number | null;
  expenseTotal: number;
  expenseCount?: number;
  unpricedExpenseCount?: number;
  postedRefundTotal?: number;
  /** Net posted settlement, including refunds. */
  postedSettlementTotal?: number;
  financialReconciliation?: { postedRefundTotal: number };
  /** Charge-side vendor lines, including receipt discounts. */
  grossExpenseTotal?: number;
  /** Number of negative refund-side vendor lines. */
  refundExpenseCount?: number;
  /**
   * A foreign-currency purchase reconciles its paperwork in the currency it
   * was stated in: the source-priced lines against the source stated total.
   */
  sourceCurrency?: string | null;
  sourceStatedTotalMinor?: number | null;
  /** Sum of the vendor lines' `sourceCostMinor`, priced lines only. */
  sourceExpenseTotalMinor?: number | null;
  /** Charge-side source-priced vendor lines, including receipt discounts. */
  sourceGrossExpenseTotalMinor?: number;
  /** Vendor lines carrying a `sourceCostMinor`. */
  sourceExpenseCount?: number;
  /** Vendor lines stated in a foreign currency with no source cost yet. */
  sourceUnpricedExpenseCount?: number;
  /** USD value of charge-side USD-native fees excluded from the FX principal. */
  chargeUsdNativeFeeTotal?: number;
};

/**
 * What a purchase's paperwork is compared with: the vendor's own lines, never
 * a reimbursement, in the currency the total was stated in. The verdict and
 * every gap shown beside it read this one comparison. Null without a stated
 * total.
 */
export const purchasePaperwork = (p: PurchasePaperworkInput) => {
  const isForeign =
    p.sourceCurrency != null && p.sourceStatedTotalMinor != null;
  if (!isForeign && p.statedTotal === null) return null;
  const statedMinor = isForeign
    ? p.sourceStatedTotalMinor!
    : cents(p.statedTotal!);
  const vendorMinor = isForeign
    ? (p.sourceExpenseTotalMinor ?? 0)
    : cents(p.expenseTotal);
  return {
    /** Stated in another currency than USD, and so compared in it. */
    isForeign,
    currency: isForeign ? p.sourceCurrency! : "USD",
    statedMinor,
    vendorMinor,
    gapMinor: vendorMinor - statedMinor,
    toleranceMinor: isForeign
      ? sourceReconciliationToleranceMinor(p.sourceCurrency!)
      : cents(RECONCILIATION_TOLERANCE),
    /**
     * The same gap in USD cents, which is what bank activity is in. FX pricing
     * nets the refund-side USD fee into the posted refund. Only a charge-side
     * USD fee needs removing from the expense total.
     */
    usdGapMinor:
      p.statedTotal === null
        ? null
        : cents(p.expenseTotal) -
          cents(p.statedTotal) -
          (isForeign ? cents(p.chargeUsdNativeFeeTotal ?? 0) : 0),
  };
};
export type PurchasePaperwork = NonNullable<
  ReturnType<typeof purchasePaperwork>
>;

export const reconcilePurchase = (
  p: PurchasePaperworkInput,
): PurchaseReconciliation => {
  const paperwork = purchasePaperwork(p);
  if (paperwork === null) return "unknown";
  const { isForeign, vendorMinor: net, statedMinor, usdGapMinor } = paperwork;
  const tolerance = paperwork.toleranceMinor;
  if (Math.abs(net - statedMinor) <= tolerance) return "match";
  if ((isForeign ? p.sourceExpenseCount : p.expenseCount) === 0)
    return "unknown";

  if (
    (p.unpricedExpenseCount ?? 0) > 0 ||
    (isForeign && (p.sourceUnpricedExpenseCount ?? 0) > 0)
  )
    return "mismatch";

  if (usdGapMinor !== null) {
    const postedRefund = cents(
      p.postedRefundTotal ?? p.financialReconciliation?.postedRefundTotal ?? 0,
    );
    if (
      usdGapMinor < -cents(RECONCILIATION_TOLERANCE) &&
      postedRefund === usdGapMinor
    )
      return "refund_adjusted";
  }

  const gross = isForeign
    ? p.sourceGrossExpenseTotalMinor
    : p.grossExpenseTotal == null
      ? undefined
      : cents(p.grossExpenseTotal);
  if (
    (p.refundExpenseCount ?? 0) > 0 &&
    Math.abs(net) <= tolerance &&
    gross !== undefined &&
    Math.abs(gross - statedMinor) <= tolerance &&
    p.postedSettlementTotal !== undefined &&
    cents(p.postedSettlementTotal) === 0
  )
    return "refund_adjusted";
  return "mismatch";
};

/**
 * One invoice spanning trades — Flow Form Plumbing's $2,516 covering both
 * rough-in and fixtures. Explicitly **not** for payment schedules: those are
 * separate transactions, so they are separate Purchases.
 */
export const linkExpensesToPurchaseInput = z.object({
  purchaseId: purchaseShortcode,
  expenseIds: z.array(expenseShortcode).min(1),
});
export type LinkExpensesToPurchaseInput = z.infer<
  typeof linkExpensesToPurchaseInput
>;

export const MAX_SPLIT_EXPENSE_PARTS = 100;

export const splitExpenseInput = z.object({
  expenseId: expenseShortcode,
  /**
   * Required by the write path when the original has explicit household
   * attribution. Copying those weights to every part and clearing them are
   * both defensible, but neither is a safe implicit default.
   */
  attributionPolicy: z.enum(["inherit", "clear"]).optional(),
  /**
   * Itemization basis for every replacement part. Defaults to the original's
   * `lineBasis`. Pass `"item_line"` when splitting an `"allocation"` lump into
   * itemized receipt lines so Purchase itemization coverage updates and
   * `finance.undo_split` stays intact. Downgrading `"item_line"` to
   * `"allocation"` is refused.
   */
  lineBasis: expenseLineBasisSchema.optional(),
  /**
   * The currency the parts were stated in when the original was a foreign
   * purchase (or is being itemized from a foreign invoice). Each part then
   * carries its `sourceCostMinor`; `cost` stays the pro-rated USD.
   */
  sourceCurrency: foreignCurrencyCode.nullable().optional(),
  parts: z
    .array(
      z.object({
        name: z.string().min(1),
        // Deliberately unconstrained, not `positiveMoney` — a split part can
        // carry a negative cost (e.g. splitting off a refund/credit line),
        // matching the parent Expense.cost it divides. See
        // negative-expenses-family-contributions in memory.
        cost: money,
        /** The part's source-currency code; requires the split's `sourceCurrency`. */
        sourceCurrency: foreignCurrencyCode.nullable().optional(),
        /** The part's cost in source-currency minor units (cents for EUR, yen for JPY). */
        sourceCostMinor: z.number().int().nullable().optional(),
        lineKind: expenseLineKindSchema.optional(),
        costType: costTypeSchema,
        spendingCategoryId: spendingCategoryShortcode
          .nullable()
          .optional()
          .describe(
            "Omit to preserve the original stored override; pass null to use inherited classification, or a category to explicitly classify this part.",
          ),
        trade: tradeSchema.nullable(),
        projectId: projectShortcode.nullable().default(null),
        productId: productShortcode.nullable().default(null),
        outingId: outingShortcode.nullable().optional(),
        // Signed, zero only on a negative cost — same rule as
        // `Expense.productQuantity`. The cost-dependent half is enforced by
        // `assertQuantitySignMatchesCost` on the write path.
        productQuantity: z
          .number()
          .nullable()
          .default(null)
          .describe(PRODUCT_QUANTITY_DESCRIPTION),
        notes: z
          .string()
          .nullable()
          .optional()
          .describe(
            "Omit to inherit the original Expense notes; pass null to clear them for this part.",
          ),
      }),
    )
    .min(2)
    .max(MAX_SPLIT_EXPENSE_PARTS),
});
export type SplitExpenseInput = z.infer<typeof splitExpenseInput>;

export type SplitExpenseDelta = {
  originalCost: number | null;
  partsSum: number;
  delta: number | null;
};

export const splitExpenseDelta = (
  originalCost: number | null,
  partCosts: number[],
): SplitExpenseDelta => {
  const partsSumCents = partCosts.reduce((sum, cost) => sum + cents(cost), 0);
  const partsSum = dollars(partsSumCents);
  if (originalCost === null) {
    return { originalCost: null, partsSum, delta: null };
  }
  const deltaCents = partsSumCents - cents(originalCost);
  return { originalCost, partsSum, delta: dollars(deltaCents) };
};

/**
 * The words a split and its checks share, so web, native and the write path never describe the
 * same refusal differently.
 */
export const SPLIT_NEEDS_PURCHASE_REASON =
  "Record this expense's vendor first — a split files its parts under the same purchase.";

/**
 * One part as typed: every field a person edits stays text or a plain choice, so a half-typed
 * amount is representable. `projectId` is blank for none; `keepProduct` hands the original's
 * product link to this part (at most one part).
 */
export const splitPartDraft = z.object({
  lineKind: expenseLineKindSchema.optional(),
  name: z.string(),
  cost: z.string(),
  /** The part's amount as typed in the split's source currency; USD is pro-rated from it. */
  sourceCost: z.string().optional(),
  costType: costTypeSchema,
  trade: tradeSchema.nullable(),
  projectId: z.string(),
  keepProduct: z.boolean(),
  /** Optional explicit product shortcode when splitting into itemized receipt lines. */
  productId: z.string().optional(),
  productQuantity: z.string(),
});
export type SplitPartDraft = z.infer<typeof splitPartDraft>;

export const purchaseSplitStartInput = z.object({
  expenseId: expenseShortcode,
});
export const purchaseSplitStartOut = z.object({
  title: z.string(),
  /** What a split does, worded once: the parts replace the expense. */
  description: z.string(),
  /** The sentence an explicit confirmation shows before the write. */
  confirm: z.string(),
  originalCost: z.number().nullable(),
  /** True when the original is an unitemized lump (`lineBasis: "allocation"`). */
  unitemized: z.boolean(),
  /** The source currency parts are entered in; null for an ordinary USD split. */
  sourceCurrency: foreignCurrencyCode.nullable().optional(),
  /** The original's cost in source-currency minor units, when it carries one. */
  originalSourceCostMinor: z.number().int().nullable().optional(),
  /** The linked product a part can inherit; null when the expense has none. */
  productName: z.string().nullable(),
  /** The note under the parts when a product can be handed to one part. */
  productNote: z.string().nullable(),
  maxParts: z.number().int(),
  /** The rows to start from: the whole cost on the first part, the second empty. */
  parts: z.array(splitPartDraft),
});

export const splitAttributionPolicy = z.enum(["inherit", "clear"]);

export const purchaseSplitCheckInput = z.object({
  expenseId: expenseShortcode,
  attributionPolicy: splitAttributionPolicy.optional(),
  /** Itemization basis for the replacement parts; defaults to the original's basis. */
  lineBasis: expenseLineBasisSchema.optional(),
  /**
   * Enter the parts in this currency: each part's `sourceCost` (or `cost`
   * when `sourceCost` is absent) is a source amount, and the original's USD
   * cost is pro-rated across the parts by those amounts.
   */
  sourceCurrency: foreignCurrencyCode.nullable().optional(),
  parts: z.array(splitPartDraft).max(MAX_SPLIT_EXPENSE_PARTS),
});
export const purchaseSplitCheckOut = z.object({
  /** The exact body to send to `purchase.split`; null while the parts cannot be saved. */
  split: splitExpenseInput.nullable(),
  /** Resolved itemization basis the replacement parts will carry. */
  lineBasis: expenseLineBasisSchema,
  /** Dollars the parts add up to, in whole cents. */
  partsTotal: z.number(),
  originalCost: z.number().nullable(),
  /** `partsTotal` minus `originalCost`; null when the original has no cost. */
  delta: z.number().nullable(),
  /** The source currency the parts were checked in; null for a USD split. */
  sourceCurrency: foreignCurrencyCode.nullable().optional(),
  /** The parts' source-currency total in minor units; null for a USD split. */
  sourcePartsTotalMinor: z.number().int().nullable().optional(),
  /** Why the parts cannot be saved yet; null when they can. */
  reason: z.string().nullable(),
  /** The line under the totals, already worded. */
  note: z.string(),
  /** True when the original carries household attribution and a policy has not been chosen. */
  needsAttributionPolicy: z.boolean(),
});

export const linkExpenseScope = z.enum([
  "vendorOrUnattached",
  "unattached",
  "any",
]);
export type LinkExpenseScope = z.infer<typeof linkExpenseScope>;

export const purchaseLinkExpensesCandidatesInput = z.object({
  purchaseId: purchaseShortcode,
  scope: linkExpenseScope.default("vendorOrUnattached"),
  search: z.string().optional(),
});
export const rawPurchaseLinkExpenseCandidate = z.object({
  id: expenseShortcode,
  name: z.string(),
  date: z.string().nullable(),
  cost: z.number().nullable(),
  trade: tradeSchema.nullable(),
  projectId: projectShortcode.nullable(),
  projectName: z.string().nullable(),
  /** Where it is filed now: "unattached", or the vendor of its current purchase. */
  current: z.string(),
  /** True when attaching moves it off another purchase. */
  filed: z.boolean(),
  /** The line under the name, already worded. */
  summary: z.string(),
});
export const purchaseLinkExpenseCandidate = withFieldEnvelopes(
  rawPurchaseLinkExpenseCandidate,
  {
    trade: expenseFieldEnvelopeFields.trade,
    projectId: expenseFieldEnvelopeFields.projectId,
  },
  expensePublicReadFields,
);
export const purchaseLinkExpensesCandidatesOut = z.object({
  scopes: z.array(z.object({ value: linkExpenseScope, label: z.string() })),
  candidates: z.array(purchaseLinkExpenseCandidate),
  /** Why the list is empty; null when it is not. */
  message: z.string().nullable(),
  /** The standing caution under the list. */
  caution: z.string(),
});

export const purchaseLinkExpensesCheckInput = z.object({
  purchaseId: purchaseShortcode,
  expenseIds: z.array(expenseShortcode).max(500),
});
export const purchaseLinkExpensesCheckOut = z.object({
  /** The ids to send to `purchase.link`; null while nothing valid is selected. */
  expenseIds: z.array(expenseShortcode).nullable(),
  selectedCount: z.number().int(),
  /** Dollars the selected expenses add up to; those without a cost add nothing. */
  selectedTotal: z.number(),
  /** The purchase's expense total once they are attached; null when nothing is selected. */
  resultingTotal: z.number().nullable(),
  /** How many selected expenses would move off another purchase. */
  movedCount: z.number().int(),
  reason: z.string().nullable(),
  /** The line under the selection, already worded. */
  note: z.string().nullable(),
  /** Set when attaching moves expenses off another purchase: the sentence to confirm. */
  confirm: z.string().nullable(),
});

export const purchaseLinkProductsCandidatesInput = z.object({
  purchaseId: purchaseShortcode,
  search: z.string().optional(),
});
/** A product offered for attaching: what the picker shows, no more. */
export const purchaseLinkProductCandidate = withFieldEnvelopes(
  z.object({
    id: productShortcode,
    name: z.string(),
    brandName: z.string().nullable(),
    price: z.number().nullable(),
    coverImageUrl: z.string().nullable(),
  }),
  {
    brandName: productFieldEnvelopeFields.brandName,
    price: productFieldEnvelopeFields.price,
  },
  productPublicReadFields,
);
export const purchaseLinkProductsCandidatesOut = z.object({
  candidates: z.array(purchaseLinkProductCandidate),
  message: z.string().nullable(),
  /** What attaching does and does not record. */
  note: z.string(),
});
export const purchaseAttachProductsInput = z.object({
  purchaseId: purchaseShortcode,
  productIds: z.array(productShortcode).min(1).max(200),
});

/** Agent-safe Purchase deletion: only already-empty vendor events qualify. */
export const deleteEmptyPurchasesInput = z.strictObject({
  ids: z
    .array(purchaseShortcode)
    .min(1)
    .max(200)
    .refine(...uniqueBy((id) => id, "ids must not contain duplicates")),
});
export type DeleteEmptyPurchasesInput = z.infer<
  typeof deleteEmptyPurchasesInput
>;

export const deleteEmptyPurchasesOut = z.object({
  deleted: z.number().int().nonnegative(),
  deletedIds: z.array(purchaseShortcode),
});
export type DeleteEmptyPurchasesOut = z.infer<typeof deleteEmptyPurchasesOut>;

export const sourceOrderMergeReceipt = z.object({
  status: z.enum(["applied", "already_applied"]),
  survivorPurchaseId: purchaseShortcode,
  retiredExpenseIds: z.array(expenseShortcode),
  movedSourceOrders: z.number().int().nonnegative(),
});

/**
 * What a purchase merge actually moved.
 *
 * Added so `merge_entity` can report a MEASURED `merged` count for purchases
 * like it does for the other three. The count is read back from the bulk
 * soft-delete's own `.returning()` rather than from `mergeIds.length`, which
 * would just quote the request back. Purchase's losers are soft-deleted before
 * `foldChargeInto` runs (the partial unique index needs the slot vacated), so
 * the count cannot come from `finalizeMerge` the way the others do.
 */
export const mergePurchasesOut = z.object({
  purchase: purchaseOut,
  mergeSummary: z.object({
    keepId: purchaseShortcode,
    /** Merged-away purchase rows, now soft-deleted tombstones. */
    deletedIds: z.array(purchaseShortcode),
    merged: z.number().int().nonnegative(),
    sourceOrder: sourceOrderMergeReceipt.optional(),
  }),
});
export type MergePurchasesOut = z.infer<typeof mergePurchasesOut>;

const reviewedDocuments = z.strictObject({
  evidence: emailAtChecksum,
  reason: z.string().trim().min(1).max(1000),
  keepOrderId: z.string().nullable(),
  duplicateOrderId: z.string().nullable(),
  lines: z
    .array(
      z.strictObject({
        duplicateId: expenseShortcode,
        duplicateCents: z.int(),
        keepId: expenseShortcode,
        keepCents: z.int(),
      }),
    )
    .min(1),
});
export type ReviewedDocuments = z.infer<typeof reviewedDocuments>;

export const mergePurchasesInput = z.object({
  keepId: purchaseShortcode,
  mergeIds: z.array(purchaseShortcode).min(1),
  reviewedDocuments: reviewedDocuments
    .optional()
    .describe(
      "Member review for sourceOrder when original documents prove one order despite different references or threads. Name a retained duplicate Email at its checksum and pair every duplicate Expense with its survivor in integer cents. The duplicate must have no settlement.",
    ),
  sourceOrder: z
    .boolean()
    .optional()
    .describe(
      "Review two accepted source documents for the same order before folding their exact matching lines. Requires one Purchase in mergeIds.",
    ),
  sameOrder: z
    .boolean()
    .optional()
    .describe(
      "Treat every Purchase in the merge as the same order even when one carries no orderId, folding duplicate or lump Expense lines through booking-fold conservation instead of summing them.",
    ),
});
export type MergePurchasesInput = z.infer<typeof mergePurchasesInput>;

/**
 * How a purchase⟷product row came to exist.
 *
 * `"link"` is an explicit `purchaseProduct` link — the sparse provenance edge
 * that exists for allocation-basis orders, whose Expenses can never carry a
 * `productId`. `"expense"` is derived: any live product-linked Expense on that
 * purchase names that product, including a planned line. `"both"` is a pair
 * carrying each edge.
 *
 * Three values rather than a boolean because the overlap is real and neither
 * half may be hidden: only a row with a link can be detached, and only an
 * expense-backed row survives that detach still relating the two.
 */
export const purchaseProductSource = z.enum(["expense", "link", "both"]);
export type PurchaseProductSource = z.infer<typeof purchaseProductSource>;

/**
 * When the explicit link was recorded, or null on an expense-derived row —
 * which has no link to stamp. Deliberately NOT backfilled from the Expense's
 * own `createdAt`: that would report a link time that never happened.
 *
 * This is the detachability test. `source` names where a row came from;
 * `linkAttachedAt !== null` is what says a link exists to remove.
 */
const linkAttachedAt = dateTime.nullable();

export const purchaseProductOut = z.object({
  displayFacts: productDisplayFactsState,
  productId: productShortcode,
  productName: z.string(),
  brandName: z.string().nullable(),
  price: moneyNullable.describe(
    "Effective valuation/costing price — display only, not spend.",
  ),
  coverImageUrl: z.url().nullable(),
  source: purchaseProductSource,
  linkAttachedAt,
  movementKinds: z
    .array(productMovementKind)
    .describe(
      "Distinct recorded movement kinds from nonfuture Expenses; an explicit link proves no movement.",
    ),
  hasPlanned: z
    .boolean()
    .describe("At least one live future Expense names this pair."),
  componentCount: z.number().int().nonnegative(),
});
export type PurchaseProductOut = z.infer<typeof purchaseProductOut>;

/** One account that paid an order: a member's explicit link, or derived from payment evidence. */
export const purchasePaymentAccountOut = z.object({
  accountId: financialAccountShortcode,
  accountName: z.string(),
  source: z
    .enum(["link", "evidence"])
    .describe(
      "`link`: a member asserted it (entity.link); `evidence`: derived on read from the order's payment evidence because no link exists. Any link replaces every derived row.",
    ),
  linkAttachedAt,
});
export type PurchasePaymentAccountOut = z.infer<
  typeof purchasePaymentAccountOut
>;

export const productPurchaseOut = z.object({
  purchaseId: purchaseShortcode,
  displayLabel: z.string().nullable(),
  date: generatedPurchaseFieldSchemas.read.date,
  vendorName: z.string().nullable(),
  orderId: z.string().nullable(),
  source: purchaseProductSource,
  linkAttachedAt,
  movementKinds: z
    .array(productMovementKind)
    .describe(
      "Distinct recorded movement kinds from nonfuture Expenses; an explicit link proves no movement.",
    ),
  hasPlanned: z
    .boolean()
    .describe("At least one live future Expense names this pair."),
});
export type ProductPurchaseOut = z.infer<typeof productPurchaseOut>;

const purchaseLinePerson = z.object({
  id: ledgerPartyShortcode,
  name: z.string(),
});

export const purchaseLinePeopleInput = z.object({
  purchaseId: purchaseShortcode,
});

/** Who each line of a Purchase is for. */
export const purchaseLinePeopleOut = z.object({
  lines: z.array(
    z.object({
      expenseId: expenseShortcode,
      name: z.string(),
      cost: z.number().nullable(),
      people: z.array(purchaseLinePerson),
      /** Names nobody yet, so `setLinePerson` may fill it. */
      open: z.boolean(),
    }),
  ),
  /** Pass back unchanged; a write refuses when a line has moved on. */
  fingerprint: z.string(),
});
export type PurchaseLinePeople = z.infer<typeof purchaseLinePeopleOut>;

export const setPurchaseLinePersonInput = z.object({
  purchaseId: purchaseShortcode,
  /** A member or guest. */
  partyId: ledgerPartyShortcode,
  expenseIds: z.array(expenseShortcode).min(1),
  fingerprint: z.string().min(1),
});
export type SetPurchaseLinePersonInput = z.infer<
  typeof setPurchaseLinePersonInput
>;

/** What a set changed; undo restores it only while the lines are untouched. */
export const purchaseLinePeopleUndo = z.object({
  purchaseId: purchaseShortcode,
  lines: z
    .array(
      z.object({
        expenseId: expenseShortcode,
        beneficiaries: z.array(ledgerAttributionInput),
      }),
    )
    .min(1),
  fingerprint: z.string().min(1),
});
export type PurchaseLinePeopleUndo = z.infer<typeof purchaseLinePeopleUndo>;

export const setPurchaseLinePersonOut = z.object({
  message: z.string(),
  undo: purchaseLinePeopleUndo,
});
export const undoPurchaseLinePersonOut = z.object({ message: z.string() });

export const purchaseReceiptInput = z.object({
  purchaseId: purchaseShortcode,
});
export type PurchaseReceiptInput = z.infer<typeof purchaseReceiptInput>;

const purchaseReceiptGap = z
  .object({
    check: z.string(),
    message: z.string(),
    missingFact: z.string().nullable(),
  })
  .meta({ id: "PurchaseReceiptGap" });

const purchaseReceiptCategory = z
  .object({
    name: z.string(),
    suggested: z.boolean(),
    amount: z.number().nullable(),
    incomplete: z.boolean(),
    label: z.string(),
  })
  .meta({ id: "PurchaseReceiptCategory" });

const purchaseReceiptLine = z
  .object({
    id: expenseShortcode,
    title: z.string(),
    isAdjustment: z.boolean(),
    lineKind: z.string().nullable(),
    lineKindLabel: z.string().nullable(),
    cost: z.number().nullable(),
    formattedCost: z.string().nullable(),
    quantityLabel: z.string().nullable(),
    date: z.string().nullable(),
    otherDayLabel: z.string().nullable(),
    planned: z.boolean(),
    plannedNote: z.string().nullable(),
    product: z
      .object({
        id: productShortcode,
        title: z.string(),
        shortenedLabel: z.string(),
      })
      .nullable(),
    project: z
      .object({
        id: z.string(),
        title: z.string(),
      })
      .nullable(),
    categories: z.array(purchaseReceiptCategory),
    expenseGaps: z.array(purchaseReceiptGap),
    productGaps: z.array(purchaseReceiptGap),
    gapSummary: z.string().nullable(),
  })
  .meta({ id: "PurchaseReceiptLine" });
export type PurchaseReceiptLine = z.infer<typeof purchaseReceiptLine>;

const purchaseReceiptTone = z.enum([
  "positive",
  "warning",
  "destructive",
  "muted",
  "neutral",
]);

export const purchaseReceiptOut = z
  .object({
    purchaseId: purchaseShortcode,
    /** Principal/unclassified items first, then taxes/shipping/discounts/adjustments. */
    items: z.array(purchaseReceiptLine),
    adjustments: z.array(purchaseReceiptLine),
    totals: z.object({
      statedTotal: z.number().nullable(),
      formattedStatedTotal: z.string().nullable(),
      expenseTotal: z.number().nullable(),
      formattedExpenseTotal: z.string().nullable(),
      expenseTotalLabel: z.string().nullable(),
      unpricedLineNote: z.string().nullable(),
      varianceAmount: z.number().nullable(),
      varianceLabel: z.string().nullable(),
      varianceTone: purchaseReceiptTone,
      reconciliationStatus: purchaseReconciliation,
      reconciliationSummary: z.string(),
    }),
    payment: z.object({
      statusLabel: z.string().nullable(),
      tone: purchaseReceiptTone,
      hasNoPaymentFound: z.boolean(),
      matchedBankPayments: z.number().nullable(),
      formattedMatchedBankPayments: z.string().nullable(),
    }),
    shipping: z.object({
      statusLabel: z.string().nullable(),
      tone: purchaseReceiptTone,
    }),
    blocks: z.array(reportBlock),
  })
  .meta({ id: "PurchaseReceiptOut" });
export type PurchaseReceiptOut = z.infer<typeof purchaseReceiptOut>;
