import { sha256HexSchema } from "./identifier-fields";
/**
 * Reviewed changes to existing diary rows, and the compact range read that
 * finds them. A change is previewed, then applied with the preview's
 * fingerprint; nothing here matches or merges rows by itself.
 */
import { z } from "zod";

import { plainDate, uniqueBy } from "./base-entity";
import { dateTime } from "./codec";
import { compactNutrition, diaryEntryRef, type DiaryEntryRef } from "./diary";
import {
  ingredientShortcode,
  ledgerPartyShortcode,
  mealFoodEntryId,
  type MealFoodEntryId,
  mealShortcode,
  productShortcode,
  recipeShortcode,
} from "./identifiers";
import { ledgerPartyRefOut } from "./ledger-party-fields";
import { mealTypeSchema } from "./meal-classification";
import { mealEntryEvidenceOut } from "./meal-fields";
import {
  mealFoodAmount,
  mealIntakeIntent,
  mealIntakeSource,
  mealIntakeState,
} from "./meal-shared";
import { nutrientKey, nutritionProvenance } from "./nutrition";

export const foodEntryKey = (id: MealFoodEntryId): string => `food:${id}`;

/**
 * Stable identity of one diary row across its two storage kinds. A food keeps
 * its id when it moves, so its meal is not part of the key.
 */
export const diaryEntryRefKey = (
  ref:
    | Pick<Extract<DiaryEntryRef, { entryKind: "food" }>, "entryKind" | "id">
    | Extract<DiaryEntryRef, { entryKind: "recipePortion" }>,
): string =>
  ref.entryKind === "food"
    ? foodEntryKey(ref.id)
    : `recipePortion:${ref.mealRecipeId}:${ref.mealId}:${ref.ledgerPartyId}`;

// ---------------------------------------------------------------------------
// Entry rows
// ---------------------------------------------------------------------------

const mealEntrySourceKind = z
  .enum(["recipe", "product", "ingredient", "manual"])
  .meta({ id: "MealEntrySourceKind" });

/** Handle, source references and provenance shared by every MCP entry row. */
export const mealEntryFields = {
  entry: diaryEntryRef.describe(
    "Handle of this row: a direct food's `id` and mealId, or a portion's mealRecipeId, target mealId and eater",
  ),
  name: z.string(),
  sourceKind: mealEntrySourceKind,
  productId: productShortcode.nullable(),
  ingredientId: ingredientShortcode.nullable(),
  recipeId: recipeShortcode.nullable(),
  sourceMealId: mealShortcode
    .nullable()
    .describe("Meal a recipe portion's batch was cooked for"),
  amount: mealFoodAmount.nullable(),
  grams: z.number().nullable(),
  isEstimate: z.boolean(),
  intakeState: mealIntakeState,
  intakeIntent: mealIntakeIntent.nullable(),
  intakeSource: mealIntakeSource,
  nutritionProvenance: nutritionProvenance.nullable(),
  evidence: mealEntryEvidenceOut.nullable(),
  nutrition: compactNutrition.describe("Null means unknown; 0 is a known zero"),
};

// ---------------------------------------------------------------------------
// meal.intakeRange
// ---------------------------------------------------------------------------

/** Longest range one read walks; a page never reads beyond its own rows. */
export const MAX_INTAKE_RANGE_DAYS = 731;

export const intakeRangeInput = z.object({
  partyId: ledgerPartyShortcode,
  from: plainDate.describe("First day, inclusive"),
  to: plainDate.describe("Last day, inclusive"),
  sourceKinds: z
    .array(mealEntrySourceKind)
    .min(1)
    .optional()
    .describe("Only these sources, such as manual entries to relink"),
  nutrition: z.enum(["kcal", "macros", "full"]).default("kcal"),
  cursor: z
    .string()
    .min(1)
    .max(1000)
    .optional()
    .describe("The previous page's nextCursor with the same inputs"),
  limit: z.number().int().min(1).max(100).default(50),
});
export type IntakeRangeInput = z.output<typeof intakeRangeInput>;

export const intakeRangeOut = z.object({
  partyId: ledgerPartyShortcode,
  from: plainDate,
  to: plainDate,
  asOf: dateTime.describe(
    "Instant every page of this walk resolves intake states at",
  ),
  items: z
    .array(
      z
        .object({
          date: plainDate,
          mealId: mealShortcode,
          mealType: mealTypeSchema.nullable(),
          ...mealEntryFields,
        })
        .meta({ id: "DiaryIntakeEntry" }),
    )
    .describe("Oldest day first"),
  nextCursor: z.string().min(1).nullable(),
});
export type IntakeRangeOut = z.infer<typeof intakeRangeOut>;

// ---------------------------------------------------------------------------
// meal.previewEntryChange / meal.applyEntryChange
// ---------------------------------------------------------------------------

const relinkTarget = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("product"), productId: productShortcode }),
    z.object({
      kind: z.literal("ingredient"),
      ingredientId: ingredientShortcode,
    }),
  ])
  .meta({ id: "MealRelinkTarget" });

const relinkChange = z.object({
  kind: z.literal("relink"),
  target: relinkTarget.describe("Catalog food these entries really were"),
  entries: z
    .array(
      z.object({
        id: mealFoodEntryId,
        amount: mealFoodAmount
          .optional()
          .describe(
            "Reviewed amount in a unit the target understands; omit to keep the entry's own",
          ),
      }),
    )
    .min(1)
    .max(50)
    .refine(
      ...uniqueBy<{ id: string }>(
        (entry) => entry.id,
        "entries must not repeat a food entry",
      ),
    ),
});

const duplicateChange = z
  .object({
    kind: z.literal("resolveDuplicates"),
    keep: diaryEntryRef.describe("Row that stays, unchanged"),
    remove: z
      .array(diaryEntryRef)
      .min(1)
      .max(20)
      .describe("Rows of the same eater and day that repeat it"),
  })
  .refine(
    ({ keep, remove }) =>
      new Set([keep, ...remove].map(diaryEntryRefKey)).size ===
      remove.length + 1,
    "keep and remove must name different rows",
  );

const mealEntryChange = z
  .discriminatedUnion("kind", [relinkChange, duplicateChange])
  .meta({ id: "MealEntryChange" });
export type MealEntryChange = z.infer<typeof mealEntryChange>;

export const previewEntryChangeInput = z.object({ change: mealEntryChange });
export const applyEntryChangeInput = z.object({
  change: mealEntryChange,
  expectedFingerprint: sha256HexSchema.describe(
    "`fingerprint` of the preview the member reviewed",
  ),
});

const entryChangeBlock = z
  .enum(["amount_missing", "already_linked"])
  .meta({ id: "MealEntryChangeBlock" });
const entryChangeWarning = z
  .enum(["amount_not_convertible", "nutrition_unknown"])
  .meta({ id: "MealEntryChangeWarning" });

const entryValue = z.object({
  name: z.string(),
  sourceKind: mealEntrySourceKind,
  amount: mealFoodAmount.nullable(),
  grams: z.number().nullable(),
  nutrition: compactNutrition,
});

const totalsChange = z
  .object({
    before: compactNutrition.nullable().describe("Null when nothing counts"),
    after: compactNutrition.nullable(),
  })
  .meta({ id: "DiaryTotalsChange" });

export const entryChangeOut = z.object({
  kind: z.enum(["relink", "resolveDuplicates"]),
  fingerprint: z.string(),
  asOf: dateTime,
  canApply: z.boolean(),
  rows: z.array(
    z
      .object({
        entry: diaryEntryRef,
        date: plainDate,
        eater: ledgerPartyRefOut,
        action: z.enum(["relink", "keep", "remove"]),
        before: entryValue,
        after: entryValue.nullable().describe("Null for a removed row"),
        evidence: mealEntryEvidenceOut
          .nullable()
          .describe(
            "Evidence the row keeps; a relinked manual entry's own name, amount and nutrients move here",
          ),
        blocked: entryChangeBlock.nullable(),
        warnings: z.array(entryChangeWarning),
        becomesUnknown: z
          .array(nutrientKey)
          .describe("Nutrients known before that the target does not supply"),
      })
      .meta({ id: "DiaryEntryReviewRow" }),
  ),
  impact: z
    .array(
      z
        .object({
          eater: ledgerPartyRefOut,
          date: plainDate,
          actual: totalsChange,
          projected: totalsChange,
        })
        .meta({ id: "DiaryEntryDayImpact" }),
    )
    .describe("Whole-day totals of each affected eater and day"),
});
export type EntryChangeOut = z.infer<typeof entryChangeOut>;

export const applyEntryChangeOut = entryChangeOut
  .omit({ canApply: true })
  .extend({ affectedMealIds: z.array(mealShortcode) });
export type ApplyEntryChangeOut = z.infer<typeof applyEntryChangeOut>;
