import { sha256HexSchema } from "./identifier-fields";
import { z } from "zod";

import { expenseBeneficiaryPortion } from "./expense-beneficiaries";
import {
  expenseShortcode,
  financialAccountShortcode,
  ledgerPartyShortcode,
  outingShortcode,
  productShortcode,
  projectShortcode,
  purchaseShortcode,
  productCategoryShortcode,
  spendingCategoryShortcode,
  vendorShortcode,
} from "./identifiers";
import {
  spendingCategoryMappingMode,
  vendorSpendingProfile,
} from "./spending-classification";

/** Suggested lines one review accepts. The preview names 100 lines, so a person
 * sees every one, and saving writes them one by one under the money lock. */
export const SUGGESTED_REVIEW_LIMIT = 100;

export const spendingClassificationReviewInput = z
  .discriminatedUnion("action", [
    z
      .object({
        action: z.literal("products"),
        productIds: z.array(productShortcode).min(1).max(500),
        productCategoryId: productCategoryShortcode,
      })
      .strict(),
    z
      .object({
        action: z.literal("productCategory"),
        productCategoryId: productCategoryShortcode,
        parentId: productCategoryShortcode.nullable().optional(),
        spendingCategoryMode: spendingCategoryMappingMode,
        spendingCategoryId: spendingCategoryShortcode.nullable().default(null),
      })
      .strict(),
    z
      .object({
        action: z.literal("vendor"),
        vendorId: vendorShortcode,
        spendingProfile: vendorSpendingProfile,
        defaultSpendingCategoryId: spendingCategoryShortcode
          .nullable()
          .default(null),
      })
      .strict(),
    z
      .object({
        action: z.literal("purchase"),
        purchaseId: purchaseShortcode,
        spendingCategoryId: spendingCategoryShortcode.nullable(),
      })
      .strict(),
    z
      .object({
        action: z.literal("expenses"),
        expenseIds: z.array(expenseShortcode).min(1).max(500),
        spendingCategoryId: spendingCategoryShortcode.nullable().default(null),
      })
      .strict(),
    z
      .object({
        action: z.literal("expenseAssignments"),
        assignments: z
          .array(
            z
              .object({
                expenseId: expenseShortcode,
                spendingCategoryId: spendingCategoryShortcode.nullable(),
                /** The suggestion shown when the person decided, null for
                 * none. Refuse if it changed or the line was confirmed. */
                suggested: spendingCategoryShortcode.nullable().optional(),
              })
              .strict(),
          )
          .min(1)
          .max(500),
        /** Accepts these sellers' suggestions together: refuse unless every
         * line's category is its suggestion and each seller's still agree. */
        acceptAllFrom: z
          .array(vendorShortcode)
          .min(1)
          .max(SUGGESTED_REVIEW_LIMIT)
          .optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("spendingCategoryMerge"),
        keepId: spendingCategoryShortcode,
        mergeIds: z.array(spendingCategoryShortcode).min(1).max(50),
      })
      .strict(),
  ])
  .superRefine((input, ctx) => {
    if (
      input.action === "productCategory" &&
      (input.spendingCategoryMode === "mapped") !==
        (input.spendingCategoryId !== null)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["spendingCategoryId"],
        message:
          "Mapped requires a category; inherit and blocked require no category.",
      });
    }
    if (
      input.action === "products" &&
      new Set(input.productIds).size !== input.productIds.length
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["productIds"],
        message: "Select each Product only once.",
      });
    }
    const selected =
      input.action === "expenses"
        ? input.expenseIds
        : input.action === "expenseAssignments"
          ? input.assignments.map((row) => row.expenseId)
          : [];
    if (new Set(selected).size !== selected.length) {
      ctx.addIssue({
        code: "custom",
        path: [input.action === "expenses" ? "expenseIds" : "assignments"],
        message: "Select each Expense only once.",
      });
    }
    if (
      input.action === "expenseAssignments" &&
      input.acceptAllFrom &&
      input.assignments.length > SUGGESTED_REVIEW_LIMIT
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["assignments"],
        message: `Accept at most ${SUGGESTED_REVIEW_LIMIT} suggested expenses at a time.`,
      });
    }
    if (
      input.action === "spendingCategoryMerge" &&
      (new Set(input.mergeIds).size !== input.mergeIds.length ||
        input.mergeIds.includes(input.keepId))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["mergeIds"],
        message: "Name each merged category once, and never the keeper.",
      });
    }
  });

const integerCents = z.string().regex(/^-?\d+$/u);
export const spendingClassificationReviewPreview = z.object({
  request: spendingClassificationReviewInput,
  fingerprint: sha256HexSchema,
  policyRevision: z.string(),
  expenseCount: z.number().int().nonnegative(),
  changedExpenseCount: z.number().int().nonnegative(),
  unpricedExpenseCount: z.number().int().nonnegative(),
  beforeUncategorizedExpenseCount: z.number().int().nonnegative(),
  afterUncategorizedExpenseCount: z.number().int().nonnegative(),
  /** Up to 100 most recent records per outcome. Counts cover the whole review. */
  recordCounts: z
    .object({
      changed: z.number().int().nonnegative(),
      assignment: z.number().int().nonnegative(),
      preserved: z.number().int().nonnegative(),
    })
    .optional(),
  records: z
    .array(
      z.object({
        expenseId: expenseShortcode,
        name: z.string().nullable(),
        outcome: z.enum(["changed", "preserved", "assignment"]),
        before: z.array(z.string().nullable()),
        after: z.array(z.string().nullable()),
      }),
    )
    .optional(),
  categoryDeltas: z.array(
    z.object({
      spendingCategoryId: spendingCategoryShortcode.nullable(),
      spendingCategoryName: z.string().nullable(),
      beforeCents: integerCents,
      afterCents: integerCents,
      deltaCents: integerCents,
    }),
  ),
});

export const spendingClassificationReviewApplyInput = z
  .object({
    request: spendingClassificationReviewInput,
    fingerprint: sha256HexSchema,
  })
  .strict();

export const spendingClassificationReviewResult = z.object({
  applied: z.literal(true),
  updatedRecords: z.number().int().nonnegative(),
  impact: spendingClassificationReviewPreview,
  undo: spendingClassificationReviewApplyInput.optional(),
});

export const UNCONFIRMED_PAGE_SIZE = 50;
/** From here a guess is worth confirming at a glance; below it is a question. */
export const SURE_SUGGESTION_PROBABILITY = 0.7;
/** What guessed a category: AI, or past orders at the same seller. */
export const categorySuggestionSource = z.enum(["model", "history"]);

/** One seller's lines whose category nobody has confirmed. */
const unconfirmedSeller = z.object({
  /** Null groups the lines with no seller. */
  vendor: z.object({ id: vendorShortcode, name: z.string() }).nullable(),
  expenseCount: z.number().int().nonnegative(),
  /** Money out, before what came back. */
  spent: z.number().nonnegative(),
  /** Refunds and other money in, as a positive amount. */
  back: z.number().nonnegative(),
  unsuggestedCount: z.number().int().nonnegative(),
  /** Suggestions at or above `SURE_SUGGESTION_PROBABILITY`. */
  sureCount: z.number().int().nonnegative(),
  suggestions: z.array(
    z.object({
      spendingCategoryId: spendingCategoryShortcode,
      name: z.string(),
      emoji: z.string().nullable(),
      expenseCount: z.number().int().positive(),
    }),
  ),
  /** Set when every suggestion of the seller names the same category. */
  acceptAll: z
    .object({
      spendingCategoryId: spendingCategoryShortcode,
      /** The largest suggested lines, up to one review. */
      expenseIds: z.array(expenseShortcode).min(1).max(SUGGESTED_REVIEW_LIMIT),
      sources: z.array(categorySuggestionSource).min(1),
      /** The lowest of them, or null when any line has none. */
      probability: z.number().nullable(),
      /** The suggested line, when there is only one. */
      onlyExpense: z
        .object({
          id: expenseShortcode,
          name: z.string(),
          date: z.string().nullable(),
        })
        .nullable(),
    })
    .nullable(),
});

const pageOffset = z.number().int().nonnegative().default(0);

export const unconfirmedSellersInput = z.strictObject({ offset: pageOffset });
export const unconfirmedSellersOut = z.object({
  sellerCount: z.number().int().nonnegative(),
  expenseCount: z.number().int().nonnegative(),
  sellers: z.array(unconfirmedSeller),
});

export const unconfirmedExpensesInput = z.strictObject({
  /** Null reads the lines with no seller. */
  vendorId: vendorShortcode.nullable(),
  offset: pageOffset,
});
const suggestedCategory = z.object({
  spendingCategoryId: spendingCategoryShortcode,
  name: z.string(),
  emoji: z.string().nullable(),
  probability: z.number().nullable(),
});
const ledgerPartyRef = z.object({
  id: ledgerPartyShortcode,
  name: z.string(),
});
export const unconfirmedExpensesOut = z.object({
  /** Null when the seller has nothing left to confirm. */
  seller: unconfirmedSeller.nullable(),
  expenses: z.array(
    z.object({
      id: expenseShortcode,
      name: z.string(),
      date: z.string().nullable(),
      amount: z.number().nullable(),
      notes: z.string().nullable(),
      orderId: z.string().nullable(),
      /** The order's effective buyer, null when unknown. */
      purchaser: ledgerPartyRef.nullable(),
      /** Who it was for, largest share first. A null party is a share nobody
       * is recorded for; `basis` tells a recorded share from an assumed one. */
      beneficiaries: z.array(
        z.object({
          party: ledgerPartyRef.nullable(),
          basis: expenseBeneficiaryPortion.shape.basis,
        }),
      ),
      /** Its own, else the order's default, as the expense list shows them. */
      project: z.object({ id: projectShortcode, name: z.string() }).nullable(),
      outing: z.object({ id: outingShortcode, name: z.string() }).nullable(),
      suggestion: suggestedCategory
        .extend({
          source: categorySuggestionSource,
          /** The same answer's second choice, when it can still be chosen. */
          runnerUp: suggestedCategory.nullable(),
        })
        .nullable(),
      /** The bank transaction this expense was booked from. */
      transaction: z
        .object({
          description: z.string().nullable(),
          category: z.string().nullable(),
          account: z.object({
            id: financialAccountShortcode,
            name: z.string(),
          }),
          notes: z.string().nullable(),
        })
        .nullable(),
      /** Set when it was paid from a payment-app balance. */
      paymentApp: z
        .object({ person: z.string().nullable(), memo: z.string().nullable() })
        .nullable(),
      /** For a refund, the latest earlier charge here large enough to be its
       * origin. A hint: nothing links the two. */
      possibleOrigin: z
        .object({
          id: expenseShortcode,
          name: z.string(),
          date: z.string(),
          amount: z.number(),
        })
        .nullable(),
    }),
  ),
});

export type UnconfirmedSeller = z.infer<typeof unconfirmedSeller>;
export type UnconfirmedExpense = z.infer<
  typeof unconfirmedExpensesOut
>["expenses"][number];
export type SpendingClassificationReviewInput = z.infer<
  typeof spendingClassificationReviewInput
>;
export type SpendingClassificationReviewPreview = z.infer<
  typeof spendingClassificationReviewPreview
>;
export type SpendingClassificationReviewApplyInput = z.infer<
  typeof spendingClassificationReviewApplyInput
>;
