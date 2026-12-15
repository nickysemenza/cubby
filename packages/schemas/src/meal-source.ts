import { z } from "zod";

import { isExcludedDietaryMirrorSource } from "./dietary-mirror";
import { externalIdSource } from "./external-id";
import { mealFoodNutrients } from "./meal-fields";

export const sourceRowIdentity = z.strictObject({
  source: externalIdSource
    .max(64)
    .refine((source) => !isExcludedDietaryMirrorSource(source), {
      message:
        "Health dietary mirrors cannot be logged as additional servings.",
    }),
  rowKey: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe(
      "Stable row ID within this source and member. Give each serving its own key, even when all food values match.",
    ),
});

export const mealSourceEvidence = z.strictObject({
  label: z.string().trim().min(1).max(200),
  sourceTime: z
    .union([z.iso.datetime({ offset: true, local: true }), z.iso.time()])
    .optional()
    .describe(
      "Original source timestamp or household wall-clock time. A time without a date uses the supplied meal date. The supplied date and slot govern diary placement.",
    ),
  nutrients: mealFoodNutrients
    .optional()
    .describe(
      "Original nutrient totals for this serving. Omit unreported nutrients and preserve reported zeros.",
    ),
  evidence: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .describe(
      "Source export or record locator and any relevant evidence notes.",
    ),
});

/** Shared diary reads only indicate that an entry originated in an import. */
export const mealSourceAttribution = z.strictObject({
  kind: z.literal("historical_import"),
});
export type MealSourceAttribution = z.infer<typeof mealSourceAttribution>;

export const mealSourceProvenance = sourceRowIdentity
  .extend(mealSourceEvidence.shape)
  .meta({ id: "MealSourceProvenance" });
export type MealSourceProvenance = z.infer<typeof mealSourceProvenance>;
