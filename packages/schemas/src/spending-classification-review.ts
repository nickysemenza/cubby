import { z } from "zod";

import {
  expenseShortcode,
  productShortcode,
  purchaseShortcode,
  productCategoryShortcode,
  spendingCategoryShortcode,
  vendorShortcode,
} from "./identifiers";
import {
  spendingCategoryMappingMode,
  vendorSpendingProfile,
} from "./spending-classification";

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
              })
              .strict(),
          )
          .min(1)
          .max(500),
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
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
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
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();

export const spendingClassificationReviewResult = z.object({
  applied: z.literal(true),
  updatedRecords: z.number().int().nonnegative(),
  impact: spendingClassificationReviewPreview,
  undo: spendingClassificationReviewApplyInput.optional(),
});

export type SpendingClassificationReviewInput = z.infer<
  typeof spendingClassificationReviewInput
>;
export type SpendingClassificationReviewPreview = z.infer<
  typeof spendingClassificationReviewPreview
>;
export type SpendingClassificationReviewApplyInput = z.infer<
  typeof spendingClassificationReviewApplyInput
>;
