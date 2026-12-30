import type { ProductId } from "@cubby/schemas/identifiers";
import { uniq } from "es-toolkit";

import { loadIngredientIdsForProducts } from "~/domains/product/server/repo/pricing";
import type { Database } from "~/server/db";
import type { RecipeCostingPort } from "~/server/entity-kernel/ports";

/**
 * Expense writes own historical unit-cost changes; recipes depend on the
 * affected Products' ingredients. The recompute itself stays behind the
 * injected `RecipeCostingPort`; this only resolves which ingredients to hand it.
 */
export const recomputeRecipesForPriceAffectedProducts = async (
  db: Database,
  recipeCosting: Pick<RecipeCostingPort, "recomputeForIngredients">,
  productIds: readonly ProductId[],
  source: string,
): Promise<void> => {
  const ids = uniq(productIds);
  if (ids.length === 0) return;
  const ingredientIds = await loadIngredientIdsForProducts(db, ids);
  return await recipeCosting.recomputeForIngredients(uniq(ingredientIds), {
    source,
  });
};
