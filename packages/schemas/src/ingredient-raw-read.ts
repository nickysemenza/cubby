import { rawRecipeMcpReference } from "./recipe-raw-read";
/** Repository/compiler projections. Public Ingredient reads use generated envelopes. */
import { readSchemas as definitionSchemas } from "./entity-definitions/02-ingredient.entity";
import { z } from "zod";
import {
  rawProductWithMappings,
  rawProductWithMappingsAndFood,
  rawProductMcpWithMappings,
  rawProductMcpWithMappingsAndFood,
} from "./product-raw-read";
import { rawRecipeTopLevel, recipeRefOut } from "./recipe-shared";
import { recipeUsageOut, recipeUsageMcpEntityOut } from "./recipe-fields";

export const rawIngredientOutput = definitionSchemas.output;
export const rawIngredientList = definitionSchemas.list;
export const rawIngredientDetail = definitionSchemas.detail;
export const rawIngredientMcpList = rawIngredientList.extend({
  product: z.array(rawProductMcpWithMappings),
});
export const rawIngredientMcpDetail = rawIngredientDetail.extend({
  recipe: rawRecipeMcpReference.nullable(),
  recipeUsages: z.array(recipeUsageMcpEntityOut),
  product: z.array(rawProductMcpWithMappingsAndFood),
});
export const rawIngredientWithRecipesAndProduct = rawIngredientOutput.extend({
  recipe: rawRecipeTopLevel.nullable(),
  recipeUsages: z.array(recipeUsageOut),
  appearsInRecipes: z.array(recipeRefOut),
  product: z.array(rawProductWithMappings),
});
const rawIngredientWithFoodLean = rawIngredientOutput.extend({
  product: z.array(rawProductWithMappingsAndFood),
});
export type RawIngredientDetail = z.output<typeof rawIngredientDetail>;
export type RawIngredientWithRecipesAndProduct = z.output<
  typeof rawIngredientWithRecipesAndProduct
>;
export type RawIngredientWithFoodLean = z.output<
  typeof rawIngredientWithFoodLean
>;
