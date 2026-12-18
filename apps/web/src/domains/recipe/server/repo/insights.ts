import { estimateFigure, type MeasureEstimate } from "@cubby/schemas/nutrition";
import { sql } from "drizzle-orm";
import { groupBy, median } from "es-toolkit";

import { HOUSEHOLD_TIMEZONE } from "~/lib/household-date";
import { resolveRecipeServingBounds } from "~/lib/recipe-servings";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { recipe } from "~/server/db/schema";

/** Coverage of the current collection by month added. Compute the overall
 * median over recipes, not monthly medians. */
export async function recipeInsights(db: Database) {
  const rows = await getDb(db)
    .select({
      month: sql<string>`to_char(${recipe.createdAt} AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE}, 'YYYY-MM')`,
      yield: recipe.yield,
      servings: recipe.servings,
      calories: sql<MeasureEstimate | null>`${recipe.totals} #> '{nutrition,kcal}'`,
      cost: sql<MeasureEstimate | null>`${recipe.totals} -> 'cost'`,
    })
    .from(recipe)
    .where(notDeleted(recipe))
    .orderBy(recipe.createdAt);
  const costs: number[] = [];
  const months = Array.from(
    Object.entries(groupBy(rows, (row) => row.month)),
    ([month, group]) => {
      const priced: number[] = [];
      for (const row of group) {
        const batchCost = estimateFigure(row.cost ?? undefined, 2);
        if (batchCost == null) continue;
        const servings = resolveRecipeServingBounds(row);
        if (!servings || servings.upper != null || servings.lower <= 0)
          continue;
        const cost = batchCost / servings.lower;
        priced.push(cost);
        costs.push(cost);
      }
      return {
        month,
        recipes: group.length,
        withCalories: group.filter(
          (row) => estimateFigure(row.calories ?? undefined, 0) !== null,
        ).length,
        withServingCost: priced.length,
        medianServingCost: priced.length ? median(priced) : null,
      };
    },
  );
  return { months, medianServingCost: costs.length ? median(costs) : null };
}
