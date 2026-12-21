import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { z } from "zod";

import { spendingCategoryShortcode } from "./identifier-fields";

const spendingCategoryMappingModeValues = [
  "inherit",
  "mapped",
  "blocked",
] as const;
export const spendingCategoryMappingMode = z.enum(
  spendingCategoryMappingModeValues,
);
const vendorSpendingProfileValues = [
  "unspecified",
  "mixed_retail",
  "food_retail",
  "restaurant",
  "coffee_shop",
  "single_category",
] as const;
export const vendorSpendingProfile = z.enum(vendorSpendingProfileValues);

export const spendingCategoryAllocationSchema = z.object({
  spendingCategoryId: spendingCategoryShortcode.nullable(),
  spendingCategoryName: z.string().nullable(),
  amount: z.number().nullable(),
  basis: z.enum(["principal", "positive", "refund", "default", "unclassified"]),
  incomplete: z.boolean(),
  /** The category is only a saved AI suggestion. Absent when it is not. */
  suggested: z.literal(true).optional(),
});
export const spendingCategoryAllocationsSchema = withNativeMeta(
  z.array(spendingCategoryAllocationSchema),
  { nativeRecord: true },
);
export const spendingCategorySummarySchema = withNativeMeta(
  z.object({
    state: z.enum([
      "single",
      "mixed",
      "partial",
      "unclassified",
      "not_applicable",
    ]),
    categories: z.array(
      z.object({
        id: spendingCategoryShortcode,
        name: z.string(),
        amount: z.number().nullable(),
        /** Some of it rests only on a saved AI suggestion. Absent when none does. */
        suggested: z.literal(true).optional(),
      }),
    ),
    lineCount: z.number().int().nonnegative(),
    categorizedLineCount: z.number().int().nonnegative(),
    uncategorizedLineCount: z.number().int().nonnegative(),
    complete: z.boolean(),
    amountsKnown: z.boolean(),
  }),
  { nativeRecord: true },
);
/** Marks a category that only a saved AI suggestion supplies. */
export const SUGGESTED_CATEGORY_LABEL = "AI suggestion";

export type SpendingCategorySummary = z.infer<
  typeof spendingCategorySummarySchema
>;

export const spendingCategorySummaryLabels = {
  single: "Single category",
  mixed: "Mixed categories",
  partial: "Partially classified",
  unclassified: "Unclassified",
  not_applicable: "Not applicable",
} satisfies Record<SpendingCategorySummary["state"], string>;
export type SpendingCategoryAllocation = z.infer<
  typeof spendingCategoryAllocationSchema
>;

export type SpendingCategoryMappingMode = z.infer<
  typeof spendingCategoryMappingMode
>;
export type VendorSpendingProfile = z.infer<typeof vendorSpendingProfile>;

export const categoryMappingSchema = z.object({
  state: z.enum(["direct", "inherited", "blocked", "unmapped"]),
  category: z
    .object({
      id: spendingCategoryShortcode,
      name: z.string(),
      emoji: z.string().nullable(),
    })
    .nullable(),
  source: z.object({ id: z.string(), name: z.string() }).nullable(),
  path: z.string(),
});
