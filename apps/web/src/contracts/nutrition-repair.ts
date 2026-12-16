import {
  ingredientShortcode,
  productShortcode,
} from "@cubby/schemas/identifiers";
import { productLabelNutrition } from "@cubby/schemas/nutrition";
import { fdcId } from "@cubby/schemas/usda-food";
import { z } from "zod";

const repairProduct = z
  .strictObject({
    id: productShortcode,
    fdcId: fdcId.optional(),
    source: z.string().trim().min(1).max(1000),
    packageAmount: z
      .strictObject({
        value: z.number().positive(),
        unit: z.enum(["oz", "lb", "g", "kg"]),
      })
      .optional(),
    servingGrams: z.number().positive().optional(),
    label: productLabelNutrition.optional(),
  })
  .refine(
    (p) =>
      Boolean(p.fdcId || p.packageAmount || p.servingGrams || p.label) &&
      !(p.label && (p.servingGrams || p.fdcId)),
    "Supply the serving size once, inside the label when present.",
  );
export const nutritionRepair = z
  .strictObject({
    ingredientId: ingredientShortcode,
    products: z.array(repairProduct).min(1).max(20),
  })
  .refine(
    (v) => new Set(v.products.map((p) => p.id)).size === v.products.length,
    "Include a product only once",
  );
export const repairSelection = z.strictObject({
  questionId: z.uuid(),
  selected: z.array(productShortcode).max(20).optional(),
});
export const repairPreview = z.object({
  revision: z.string(),
  products: z.array(
    z.object({ id: productShortcode, name: z.string(), change: repairProduct }),
  ),
  comparisons: z.array(
    z.object({
      productId: productShortcode.optional(),
      basis: z.string(),
      before: z.string(),
      after: z.string(),
    }),
  ),
  recipes: z.array(
    z.object({ id: z.string(), name: z.string(), amount: z.string() }),
  ),
  portions: z.array(
    z.object({
      id: z.string(),
      date: z.string(),
      mealId: z.string(),
      name: z.string(),
    }),
  ),
});
