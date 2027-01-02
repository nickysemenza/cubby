import { withFieldEnvelopes } from "./field-envelope";
import {
  financialTransactionFieldEnvelopeFields,
  financialTransactionPublicReadFields,
} from "./generated/entity-field-envelope-fields.financialTransaction.gen";
import { rawFinancialTransactionOut } from "./financial-transaction-raw-read";
import {
  postedRequiresDate,
  purchaseSettlementKinds,
} from "./financial-transaction-fields";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { z } from "zod";
import { financialTransactionFilterFields as financialTransactionBaseFilterFields } from "./generated/entity-contracts.financialTransaction.gen";
import {
  financialTransactionShortcode,
  purchaseShortcode,
} from "./identifiers";
import { entityFilterList, oneOrMany, presenceFilter } from "./pagination";
import { generatedFinancialTransactionFieldSchemas } from "./generated/entity-field-schemas.financialTransaction.gen";
import {
  type FinancialTransactionKind,
  financialTransactionKind,
  descriptorProcessor,
  financialTransactionAllocations,
  financialTransactionNonZeroAmount,
  financialTransactionItemization,
  merchantVendorCandidate,
  merchantVendorInference,
} from "./financial-transaction-fields";

/** Default date window (days) when pairing an order Purchase with a bank charge. */
export const ORDER_BANK_MATCH_WINDOW_DAYS = 14;

export {
  merchantVendorInference,
  type FinancialTransactionSourceRef,
} from "./financial-transaction-fields";

export {
  financialTransactionKind,
  financialTransactionStatus,
  type FinancialTransactionKind,
} from "./financial-transaction-fields";

/** The same bounded candidate set reaches retrieval and declared ranking. */
export const SETTLEMENT_CANDIDATE_LIMIT = 20;

export { purchaseSettlementKinds };

type PurchaseSettlementKind = (typeof purchaseSettlementKinds)[number];

/**
 * Sign rule per settlement kind, and whether it binds only while the row is
 * linked to a Purchase.
 *
 * `satisfies Record<PurchaseSettlementKind, ...>` is the point: adding a kind to
 * `purchaseSettlementKinds` without giving it a sign rule is a **compile error**.
 * Membership and signs therefore cannot drift apart, and the SQL CHECK below is
 * generated from this same table rather than hand-mirrored.
 */
const purchaseSettlementSignRules = {
  purchase: { sign: "positive", binds: "always" },
  refund: { sign: "negative", binds: "always" },
  adjustment: { sign: "any", binds: "always" },
  fee: { sign: "positive", binds: "always" },
  interest: { sign: "positive", binds: "linked" },
  income: { sign: "negative", binds: "linked" },
} as const satisfies Record<
  PurchaseSettlementKind,
  { sign: "positive" | "negative" | "any"; binds: "always" | "linked" }
>;

const purchaseSettlementKindList = purchaseSettlementKinds.join(", ");
const purchaseSettlementKindSet = new Set<FinancialTransactionKind>(
  purchaseSettlementKinds,
);

const isPurchaseSettlementKind = (
  kind: FinancialTransactionKind,
): kind is PurchaseSettlementKind => purchaseSettlementKindSet.has(kind);

export const financialTransactionSettlementViolation = (value: {
  /**
   * Whether this transaction settles any Purchase at all.
   *
   * Explicit rather than derived from a `purchaseId`, because that column is a
   * transitional mirror that is NULL for a transaction split across several
   * Purchases — such a row is very much linked, and inferring otherwise would
   * silently switch this rule off on exactly the rows it most needs to bind to.
   */
  linked: boolean;
  kind: FinancialTransactionKind;
  amount: number;
}): { path: "kind" | "amount"; message: string } | null => {
  const linked = value.linked;
  if (!isPurchaseSettlementKind(value.kind)) {
    return linked
      ? {
          path: "kind",
          message: `only ${purchaseSettlementKindList} transactions may link to a Purchase`,
        }
      : null;
  }

  const rule = purchaseSettlementSignRules[value.kind];
  if (rule.binds === "linked" && !linked) return null;
  if (rule.sign === "positive" && value.amount <= 0) {
    return {
      path: "amount",
      message:
        rule.binds === "linked"
          ? `${value.kind} linked to a Purchase must be positive`
          : `${value.kind} amounts must be positive`,
    };
  }
  if (rule.sign === "negative" && value.amount >= 0) {
    return {
      path: "amount",
      message:
        rule.binds === "linked"
          ? `${value.kind} linked to a Purchase must be negative`
          : `${value.kind} amounts must be negative`,
    };
  }
  return null;
};

const quoteKinds = (kinds: readonly string[]) =>
  kinds.map((kind) => `'${kind}'`).join(", ");

/**
 * "This row's amount has the right sign for its kind" as SQL, generated from
 * `purchaseSettlementSignRules`. Scoped to rows already known to be LINKED, so
 * `binds` is not consulted — every rule applies to a linked row.
 *
 * The database check and the allocation integrity rule use this expression.
 */
export const purchaseSettlementSignSatisfiedExpression = (columns: {
  kind: string;
  amount: string;
}): string => {
  const withSign = (sign: "positive" | "negative" | "any") =>
    purchaseSettlementKinds.filter(
      (kind) => purchaseSettlementSignRules[kind].sign === sign,
    );
  const clauses = [
    ...(withSign("positive").length
      ? [
          `(${columns.kind} IN (${quoteKinds(withSign("positive"))}) AND ${columns.amount} > 0)`,
        ]
      : []),
    ...(withSign("negative").length
      ? [
          `(${columns.kind} IN (${quoteKinds(withSign("negative"))}) AND ${columns.amount} < 0)`,
        ]
      : []),
    ...(withSign("any").length
      ? [`${columns.kind} IN (${quoteKinds(withSign("any"))})`]
      : []),
  ];
  return `(${clauses.join(" OR ")})`;
};

export const purchaseSettlementKindAllowedExpression = (kindColumn: string) =>
  `${kindColumn} IN (${quoteKinds(purchaseSettlementKinds)})`;

/** Marketplace income can include selling costs withheld from the deposit. */
export const purchaseSettlementAllowsMixedAllocations = (
  kind: FinancialTransactionKind,
) => kind === financialTransactionKind.enum.income;

const financialTransactionCreateFields =
  generatedFinancialTransactionFieldSchemas.create;

/** Opaque digest of a Purchase's payment-relevant state when a form opened. */
const purchasePaymentRevisionSchema = z.string().min(1).max(160);

export const purchasePaymentStateInput = z.object({
  purchaseId: purchaseShortcode,
});

export const purchasePaymentStateOut = z.object({
  purchaseId: purchaseShortcode,
  revision: purchasePaymentRevisionSchema,
  date: z.string().nullable(),
  statedTotal: z.number().nullable(),
  expenseCount: z.number().int().nonnegative(),
  expenseTotal: z.number(),
  paymentCount: z.number().int().nonnegative(),
  paymentTotal: z.number(),
});
export type PurchasePaymentStateOut = z.infer<typeof purchasePaymentStateOut>;

const settlementStateSchema = z.object({
  purchaseId: z.string().nullable(),
  allocations: financialTransactionAllocations.optional(),
  expectedPurchaseRevision: purchasePaymentRevisionSchema.optional(),
  kind: financialTransactionKind,
  amount: financialTransactionNonZeroAmount,
});

/**
 * The refusal when a transaction's allocations do not sum to its amount, compared
 * in whole cents; null when they do. Shared by the input schema and the repository
 * write so both refuse with the same words.
 */
export const allocationSumViolation = (
  allocationAmounts: readonly bigint[],
  transactionAmount: bigint,
): string | null => {
  const total = allocationAmounts.reduce((sum, amount) => sum + amount, 0n);
  const rendered = (value: bigint) => {
    const magnitude = value < 0n ? -value : value;
    return `${value < 0n ? "-" : ""}${magnitude / 100n}.${String(magnitude % 100n).padStart(2, "0")}`;
  };
  return total === transactionAmount
    ? null
    : `Allocations must sum to the transaction amount: got ${rendered(total)}, expected ${rendered(transactionAmount)}.`;
};

const validSettlementState = <T extends z.ZodType>(schema: T) =>
  schema.superRefine((value, ctx) => {
    const result = settlementStateSchema.safeParse(value);
    // The underlying fields report invalid wire amounts before we compare totals.
    if (!result.success) return;
    const transaction = result.data;
    const allocations = transaction.allocations ?? [];

    // `purchaseId` is sugar for one allocation of the full amount. Supplying
    // both is only coherent when they agree; picking a winner silently would
    // make the input's meaning depend on which field the writer trusted.
    if (transaction.purchaseId !== null && allocations.length > 0) {
      const agrees =
        allocations.length === 1 &&
        allocations[0]?.purchaseId === transaction.purchaseId &&
        allocations[0].amount === transaction.amount;
      if (!agrees)
        ctx.addIssue({
          code: "custom",
          message:
            "purchaseId and allocations disagree. purchaseId is shorthand for one allocation of the full amount — supply one or the other.",
          path: ["allocations"],
        });
    }

    if (allocations.length > 0) {
      const sumViolation = allocationSumViolation(
        allocations.map((row) => moneyToMinor(row.amount)),
        moneyToMinor(transaction.amount),
      );
      if (sumViolation)
        ctx.addIssue({
          code: "custom",
          message: sumViolation,
          path: ["allocations"],
        });
      if (allocations.some((row) => row.amount === 0)) {
        ctx.addIssue({
          code: "custom",
          message: "An allocation of zero says nothing — remove it instead.",
          path: ["allocations"],
        });
      } else if (
        !purchaseSettlementAllowsMixedAllocations(transaction.kind) &&
        allocations.some(
          (row) => Math.sign(row.amount) !== Math.sign(transaction.amount),
        )
      )
        ctx.addIssue({
          code: "custom",
          message:
            "every allocation must carry the same sign as its transaction; a charge and a credit are two settlement events",
          path: ["allocations"],
        });
    }

    const violation = financialTransactionSettlementViolation({
      linked: transaction.purchaseId !== null || allocations.length > 0,
      kind: transaction.kind,
      amount: transaction.amount,
    });
    if (violation) {
      ctx.addIssue({
        code: "custom",
        message: violation.message,
        path: [violation.path],
      });
    }

    if (
      transaction.expectedPurchaseRevision !== undefined &&
      transaction.purchaseId === null &&
      allocations.length !== 1
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "expectedPurchaseRevision requires a single linked Purchase via purchaseId or a single allocation",
        path: ["expectedPurchaseRevision"],
      });
    }
  });

export const financialTransactionCreateInput = validSettlementState(
  postedRequiresDate(
    z
      .object({
        ...financialTransactionCreateFields,
        expectedPurchaseRevision: purchasePaymentRevisionSchema.optional(),
      })
      .strict(),
  ),
);
export type FinancialTransactionCreateInput = z.infer<
  typeof financialTransactionCreateInput
>;

// A partial update can modify only one half of the posted/status pair. The
// repository validates the resulting persisted state after applying the patch.
export const financialTransactionUpdateData = z
  .object(generatedFinancialTransactionFieldSchemas.update)
  .strict();
export type FinancialTransactionUpdateData = z.infer<
  typeof financialTransactionUpdateData
>;

/** The allocation-integrity gap, the one state its filter selects. */
export const financialTransactionAllocationIntegrity = z.enum(["defect"]);

export const financialTransactionFilterFields = {
  ...financialTransactionBaseFilterFields,
  purchaseId: entityFilterList(purchaseShortcode).optional(),
  purchasePresenceFilter: presenceFilter,
  itemization: oneOrMany(financialTransactionItemization).optional(),
  allocationIntegrity: oneOrMany(
    financialTransactionAllocationIntegrity,
  ).optional(),
  descriptorProcessor: oneOrMany(descriptorProcessor).optional(),
  source: oneOrMany(z.string().min(1)).optional(),
  externalId: oneOrMany(z.string().min(1)).optional(),
};
export const financialTransactionFiltersSchema = z.object(
  financialTransactionFilterFields,
);

export const financialTransactionSourceOptionsOut = z.array(
  z.object({ source: z.string(), count: z.number().int() }),
);
export type FinancialTransactionSourceOptionsOut = z.infer<
  typeof financialTransactionSourceOptionsOut
>;
export type FinancialTransactionFilters = z.infer<
  typeof financialTransactionFiltersSchema
>;

export type MerchantVendorCandidate = z.infer<typeof merchantVendorCandidate>;
export type MerchantVendorInference = z.infer<typeof merchantVendorInference>;

export const merchantVendorInferenceInput = z.object({
  merchant: z.string(),
});

export const financialTransactionOut = withFieldEnvelopes(
  rawFinancialTransactionOut,
  financialTransactionFieldEnvelopeFields,
  financialTransactionPublicReadFields,
);

export const mergeFinancialTransactionsInput = z.object({
  keepId: financialTransactionShortcode,
  mergeIds: z.array(financialTransactionShortcode).min(1),
});
export type MergeFinancialTransactionsInput = z.infer<
  typeof mergeFinancialTransactionsInput
>;

export const mergeFinancialTransactionsOut = z.object({
  financialTransaction: financialTransactionOut,
  mergeSummary: z.object({
    keepId: financialTransactionShortcode,
    /** Merged-away financial transaction rows, now soft-deleted tombstones. */
    deletedIds: z.array(financialTransactionShortcode),
    merged: z.number().int().nonnegative(),
    /** Purchases folded during the merge, with their surviving Purchase shortcode. */
    foldedPurchases: z.array(
      z.object({
        keepId: purchaseShortcode,
        deletedId: purchaseShortcode,
      }),
    ),
    repointedAllocations: z.number().int().nonnegative(),
    repointedSourceRecords: z.number().int().nonnegative(),
    repointedExpenses: z.number().int().nonnegative(),
    repointedTransfers: z.number().int().nonnegative(),
  }),
});
export type MergeFinancialTransactionsOut = z.infer<
  typeof mergeFinancialTransactionsOut
>;

export const financialTransactionMergePreviewOut = z.object({
  keepId: financialTransactionShortcode,
  mergeIds: z.array(financialTransactionShortcode),
  canProceed: z.boolean(),
  blockers: z.array(z.string()),
  plannedPurchaseFolds: z.array(
    z.object({
      keepId: purchaseShortcode,
      mergeId: purchaseShortcode,
    }),
  ),
  repointedAllocations: z.number().int().nonnegative(),
  repointedSourceRecords: z.number().int().nonnegative(),
  repointedExpenses: z.number().int().nonnegative(),
  repointedTransfers: z.number().int().nonnegative(),
});
export type FinancialTransactionMergePreviewOut = z.infer<
  typeof financialTransactionMergePreviewOut
>;
