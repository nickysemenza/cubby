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
export const groupedNutritionRepair = z
  .strictObject({
    ingredientId: ingredientShortcode,
    products: z.array(repairProduct).min(1),
  })
  .refine(
    (v) => new Set(v.products.map((p) => p.id)).size === v.products.length,
    "Include a product only once",
  );
// Bound each incoming batch. An open ingredient review can span many batches.
export const nutritionRepair = groupedNutritionRepair.safeExtend({
  products: groupedNutritionRepair.shape.products.max(20),
});
export const repairSelection = z.strictObject({
  questionId: z.uuid(),
  selected: z.array(productShortcode).optional(),
});
const packageCoverage = z.object({
  weights: z.number(),
  calories: z.number(),
  servings: z.number(),
  total: z.number(),
});
export const repairPreview = z.object({
  coverage: z.object({ before: packageCoverage, after: packageCoverage }),
  revision: z.string(),
  products: z.array(
    z.object({
      id: productShortcode,
      name: z.string(),
      fdcDescription: z.string().optional(),
      genericReference: z.string().optional(),
      deliberateSelection: z.boolean().optional(),
      change: repairProduct,
    }),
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

const catalogCursor = z.strictObject({
  id: productShortcode,
  priority: z.int().min(0).max(3),
  today: z.iso.date(),
});
export const catalogRequest = z.strictObject({
  after: catalogCursor.optional(),
  batchSize: z.int().positive().max(20).default(20),
});
export const catalogProgress = z.object({
  considered: z.number(),
  nextBatch: catalogCursor.nullable(),
});
export const catalogPreview = catalogProgress.extend({
  revision: z.string(),
  ingredients: z.array(
    z.object({
      ingredientId: ingredientShortcode,
      ingredientName: z.string(),
      recipes: repairPreview.shape.recipes,
      portions: repairPreview.shape.portions,
      products: z.array(
        z.object({
          id: productShortcode,
          name: z.string(),
          use: z.string(),
          existingServing: z.string().nullable(),
          namedPortionCount: z.number(),
          proposedServing: z
            .object({ basis: z.string(), source: z.string() })
            .nullable(),
          change: repairProduct.optional(),
          deliberateSelection: z.boolean(),
          candidateFdcIds: z.array(fdcId),
          requestPackageLabel: z.boolean(),
          gaps: z.array(z.string()),
        }),
      ),
    }),
  ),
});
