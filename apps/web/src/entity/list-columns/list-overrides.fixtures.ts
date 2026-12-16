import { cookbookListOverride } from "~/domains/cookbook/ui/list-columns";
import { expenseListOverride } from "~/domains/expense/ui/list-columns";
import {
  financialAccountListOverride,
  financialTransactionListOverride,
} from "~/domains/finance/ui/list-columns";
import { imageListOverride } from "~/domains/image/ui/list-columns";
import { ingredientListOverride } from "~/domains/ingredient/ui/list-columns";
import { inventoryListOverride } from "~/domains/inventory/ui/list-columns";
import { locationListOverride } from "~/domains/location/ui/list-columns";
import { mealListOverride } from "~/domains/meal/ui/list-columns";
import { productListOverride } from "~/domains/product/ui/list-columns";
import { purchaseListOverride } from "~/domains/purchase/ui/list-columns";
import { recipeListOverride } from "~/domains/recipe/ui/list-columns";
import { taskListOverride } from "~/domains/task/ui/list-columns";

import type { ListOverrideRegistry } from "./types";

/**
 * Test-only coverage roster; production routes import their own declaration-bound module.
 * The hand-written half of each entity's list. An entity absent here renders
 * its declared columns generically (`createEntityDisplayColumns`) with the
 * contract's delete and no runtime picklists.
 */
export const listOverrides: ListOverrideRegistry = {
  cookbook: cookbookListOverride,
  expense: expenseListOverride,
  financialAccount: financialAccountListOverride,
  financialTransaction: financialTransactionListOverride,
  image: imageListOverride,
  ingredient: ingredientListOverride,
  inventory: inventoryListOverride,
  location: locationListOverride,
  meal: mealListOverride,
  product: productListOverride,
  purchase: purchaseListOverride,
  recipe: recipeListOverride,
  task: taskListOverride,
};
