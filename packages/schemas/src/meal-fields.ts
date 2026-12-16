import { fdcId, nutritionInfo } from "@cubby/schemas/usda-food";
import { z } from "zod";
import { timestampedFields } from "./base-entity";
import { dateTime } from "./codec";
import { storedProjectionVersionsSchema } from "./field-envelope";
import {
  ingredientShortcode,
  ledgerPartyShortcode,
  mealFoodEntryId,
  mealRecipeId,
  mealShortcode,
  productShortcode,
  recipeShortcode,
} from "./identifier-fields";
import { ledgerPartyRefOut } from "./ledger-party-fields";
import {
  mealFoodAmount,
  mealIntakeIntent,
  mealScale,
  mealYieldGrams,
} from "./meal-shared";
import { nutrientKey, nutritionTotals, usdaFoodSource } from "./nutrition";
import {
  rawRecipeTopLevel,
  recipeDecisions,
  recipeTotals,
} from "./recipe-shared";

export const mealFoodNutrientValues = z.partialRecord(
  nutrientKey,
  z.number().nonnegative(),
);
export const mealFoodNutrients = mealFoodNutrientValues.refine(
  (values) => Object.values(values).some((value) => value != null),
  "Enter at least one nutrient",
);
export type MealFoodNutrients = z.infer<typeof mealFoodNutrients>;

const mealUsdaBasisUnit = z.union([z.literal("g"), z.literal("ml")]);

export const portionDescription = z.string().trim().min(1).max(512).optional();

export const mealUsdaFoodSelection = {
  portionDescription,
  sourceKind: z.literal("usda"),
  fdcId,
  amount: mealFoodAmount.extend({ unit: mealUsdaBasisUnit }),
};

export const mealUsdaFoodSnapshot = z
  .object({
    portionDescription,
    food: usdaFoodSource,
    basis: z.object({ value: z.literal(100), unit: mealUsdaBasisUnit }),
    nutritionInfo,
  })
  .meta({ id: "MealUsdaFoodSnapshot" });

/** Existing JSONB rows also support a USDA snapshot beside the portion totals. */
export type StoredMealFoodNutrients = MealFoodNutrients & {
  usda?: z.infer<typeof mealUsdaFoodSnapshot>;
};

/** Household wall-clock time an entry was eaten. */
const mealLocalTime = z
  .string()
  .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u, "Use a 24-hour HH:MM time");

/** How an estimated entry's numbers were arrived at. */
const mealEstimateProvenance = z
  .object({
    method: z
      .enum(["eyeballed", "photo", "menu", "similar_food", "model", "import"])
      .meta({ id: "MealEstimateMethod" }),
    note: z.string().trim().min(1).max(500).nullable().optional(),
  })
  .meta({ id: "MealEstimateProvenance" });

/**
 * What was originally recorded for a direct food entry. Evidence is kept for
 * review only: no read converts an amount or computes nutrition from it, and
 * an absent nutrient stays unknown rather than zero.
 */
const mealEntryEvidenceFields = {
  name: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Food name as originally entered, including full USDA descriptions",
    ),
  serving: mealFoodAmount
    .optional()
    .describe("Serving as originally entered, such as 1 bowl"),
  grams: z
    .number()
    .positive()
    .optional()
    .describe("Weight recorded with the entry; never used as a conversion"),
  localTime: mealLocalTime
    .optional()
    .describe("Household-local HH:MM it was eaten; a repeat or copy clears it"),
  nutrients: mealFoodNutrients
    .optional()
    .describe(
      "Nutrients recorded with the entry; omit unknown ones, 0 means a known zero",
    ),
  estimate: mealEstimateProvenance
    .optional()
    .describe("How estimated numbers were arrived at"),
};

export const mealEntryEvidenceInput = z
  .object({
    ...mealEntryEvidenceFields,
    fdcId: fdcId
      .optional()
      .describe(
        "USDA food originally matched; its snapshot is stored with the evidence",
      ),
  })
  .refine(
    (evidence) => Object.values(evidence).some((value) => value !== undefined),
    "Evidence must record at least one fact",
  )
  .meta({ id: "MealEntryEvidenceInput" });
export type MealEntryEvidenceInput = z.infer<typeof mealEntryEvidenceInput>;

/** Evidence as read; the stored USDA snapshot is reduced to its identity. */
export const mealEntryEvidenceOut = z
  .object({ ...mealEntryEvidenceFields, usda: usdaFoodSource.optional() })
  .meta({ id: "MealEntryEvidence" });
export type MealEntryEvidenceOut = z.infer<typeof mealEntryEvidenceOut>;

/** `MealFoodEntry.evidence`. */
export type StoredMealEntryEvidence = Omit<MealEntryEvidenceOut, "usda"> & {
  usda?: z.infer<typeof mealUsdaFoodSnapshot>;
};

const mealFoodSourceKind = z.enum(["ingredient", "product", "manual"]);

export const rawMealFoodEntryOut = z.object({
  id: mealFoodEntryId,
  mealId: mealShortcode,
  sourceKind: mealFoodSourceKind,
  ledgerPartyId: ledgerPartyShortcode,
  eater: ledgerPartyRefOut,
  productId: productShortcode.nullable(),
  ingredientId: ingredientShortcode.nullable(),
  name: z.string(),
  amount: mealFoodAmount.nullable(),
  nutrients: mealFoodNutrientValues.nullable(),
  usda: usdaFoodSource.optional(),
  isEstimate: z.boolean().default(false),
  evidence: mealEntryEvidenceOut
    .nullable()
    .optional()
    .describe("What was originally recorded, for review; never recalculated"),
  intakeIntent: mealIntakeIntent.nullable().default(null),
  intakeUpdatedAt: dateTime.nullable().default(null),
  ...timestampedFields,
});
export type RawMealFoodEntryOut = z.infer<typeof rawMealFoodEntryOut>;

export const mealRecipeInput = z.object({
  recipeId: recipeShortcode.describe("Recipe ID to plan into the meal"),
  scale: mealScale.default(1).describe("Scale multiplier (1 = as written)"),
  sortOrder: z
    .number()
    .int()
    .nullable()
    .optional()
    .describe("Sort order within the meal"),
  estimatedYieldGrams: mealYieldGrams
    .nullable()
    .optional()
    .describe(
      "Estimated total cooked yield in grams for this planned occurrence",
    ),
  decisions: recipeDecisions
    .optional()
    .meta({ opaque: true })
    .describe("Per-line cook/plan decisions keyed by transitive line path"),
});
export type MealRecipeInput = z.infer<typeof mealRecipeInput>;

const scaledTotals = nutritionTotals;

/** A recipe as summarized inside a meal (no ingredient graph). */
const rawMealRecipeSummary = rawRecipeTopLevel
  .pick({
    id: true,
    name: true,
    servings: true,
    yield: true,
  })
  .extend({
    totals: recipeTotals.nullish(),
    storedProjectionVersions: storedProjectionVersionsSchema,
  });

const mealRecipeYieldContainer = z
  .object({
    productIds: z.array(productShortcode).max(8).optional(),
    label: z.string().trim().min(1).max(160),
    grossGrams: z.number().finite().positive(),
    tareGrams: z.number().finite().nonnegative(),
  })
  .refine((c) => c.grossGrams > c.tareGrams, {
    message: "Scale reading must be greater than empty container weight",
  })
  .meta({ id: "MealRecipeYieldContainer" });
export type MealRecipeYieldContainer = z.infer<typeof mealRecipeYieldContainer>;

export const mealRecipeYieldDetails = z
  .object({
    containers: z.array(mealRecipeYieldContainer).min(1).max(16),
    approximateVolumeMl: z.number().finite().positive().nullable().optional(),
  })
  .meta({ id: "MealRecipeYieldDetails" });
export type MealRecipeYieldDetails = z.infer<typeof mealRecipeYieldDetails>;

export const rawMealRecipeOut = z.object({
  id: mealRecipeId,
  mealId: mealShortcode,
  recipeId: recipeShortcode,
  recipe: rawMealRecipeSummary,
  scale: mealScale,
  sortOrder: z.number().int().nullable(),
  estimatedYieldGrams: mealYieldGrams.nullable(),
  actualYieldGrams: mealYieldGrams.nullable(),
  yieldDetails: mealRecipeYieldDetails.nullable().optional(),
  cookNote: z.string().nullable().optional(),
  sharedGrams: z.number().int().nonnegative().default(0),
  closedAt: dateTime.nullable().optional(),
  decisions: recipeDecisions.optional(),
  /** Current recipe totals scaled to this occurrence. */
  scaledTotals,
  ...timestampedFields,
});
export type RawMealRecipeOut = z.infer<typeof rawMealRecipeOut>;

export const mealTotals = nutritionTotals;

import { displayImagesField } from "./display-images";
import { listLabel } from "./entity-definitions/label-field";
export function mealReadSchemas<S extends z.ZodRawShape>(base: z.ZodObject<S>) {
  const list = base.extend({
    displayImages: displayImagesField,
    // Server-composed text for the Cost column.
    costTotalLabel: listLabel,
  });
  return { output: base, list, detail: base };
}
