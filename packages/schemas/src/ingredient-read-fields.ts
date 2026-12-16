import { measureEstimate, nutritionEstimate } from "./nutrition";
import { z } from "zod";
import { productNutritionDisplay } from "./product-read-fields";
import { recipeUsageOut } from "./recipe-fields";
import { displayImagesField } from "./display-images";
import {
  rawProductWithMappings as productWithMappingsOut,
  rawProductWithMappingsAndFood as productWithMappingsAndFoodOut,
} from "./product-raw-read";
import { recipeRefOut } from "./recipe-shared";
import { productShortcode } from "./identifier-fields";
const ingredientProductSummary = productWithMappingsOut.pick({
  id: true,
  name: true,
  brandName: true,
  price: true,
  unitMappings: true,
  labelNutrition: true,
});

const ingredientNutritionProductOut = z.object({
  productId: productShortcode,
  name: z.string(),
  brandName: z.string().nullable(),
  display: productNutritionDisplay,
});
export type IngredientNutritionProductOut = z.infer<
  typeof ingredientNutritionProductOut
>;

export function ingredientReadSchemas<S extends z.ZodRawShape>(
  base: z.ZodObject<S>,
) {
  const list = base.extend({
    displayImages: displayImagesField,
    product: z.array(productWithMappingsOut),
    productSummaries: z.array(ingredientProductSummary).optional(),
    appearsInRecipes: z.array(recipeRefOut),
    ownRecipeCount: z.number().int(),
  });
  const detail = base.extend({
    recipeUsages: z.array(recipeUsageOut),
    appearsInRecipes: z.array(recipeRefOut),
    product: z.array(productWithMappingsAndFoodOut),
    nutritionProduct: ingredientNutritionProductOut.nullable(),
    nutritionComparison: z
      .object({
        unit: z.union([z.literal("g"), z.literal("ml")]),
        per100: nutritionEstimate,
        serving: z
          .object({
            nutrition: nutritionEstimate,
            weight: measureEstimate,
            products: z.array(
              z.object({
                productId: productShortcode,
                nutrition: nutritionEstimate,
                weight: measureEstimate,
                formulationKey: z.string().optional(),
                lowerFor: z.array(z.string()).optional(),
                upperFor: z.array(z.string()).optional(),
                referenceFdcId: z.number().int().optional(),
              }),
            ),
          })
          .optional(),
        products: z.array(
          ingredientNutritionProductOut.extend({
            stocked: z.boolean(),
            formulationKey: z.string().optional(),
            lowerFor: z.array(z.string()).optional(),
            upperFor: z.array(z.string()).optional(),
            referenceFdcId: z.number().int().optional(),
          }),
        ),
      })
      .optional(),
  });
  return { output: base, list, detail };
}
