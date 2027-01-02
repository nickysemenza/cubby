import { and, eq } from "drizzle-orm";

import {
  ingredientPricesReport,
  ingredientSellersSummary,
} from "~/domains/ingredient/server/repo/report-summary";
import { foodEditUndoOperatorBlocks } from "~/domains/nutrition/server/repo/food-edit-undo-engine";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ingredient } from "~/server/db/schema";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";
import { ingredientRecipeUsagesReport } from "~/server/generic/entity-report/repo/records";

export const reportBindings = {
  "ingredient.sellers": reportBuilder(ingredientSellersSummary),
  "ingredient.prices": reportBuilder(ingredientPricesReport),
  "ingredient.recipe-usages": reportBuilder(ingredientRecipeUsagesReport),
  "ingredient.operator": reportBuilder(async (db, code) => {
    const [row] = await getDb(db)
      .select({ id: ingredient.id })
      .from(ingredient)
      .where(and(eq(ingredient.shortcode, code), notDeleted(ingredient)))
      .limit(1);
    return {
      blocks: row
        ? await foodEditUndoOperatorBlocks(db, "ingredient", row.id, code)
        : [],
    };
  }),
};
