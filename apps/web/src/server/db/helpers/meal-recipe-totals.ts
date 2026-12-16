import { sql, type SQL } from "drizzle-orm";

// Keep in sync with hasNutritionAffectingDecisions. An explicit false or zero
// can still change the result.
export const mealRecipeAffectingDecisionsSql = (
  decisions: SQL,
) => sql`jsonb_path_exists(
  ${decisions},
  '$.* ? (exists(@.optionIndex) || exists(@.excluded) ||
    @.subRecipeMode == "on_hand" || exists(@.substituteIngredientId) ||
    exists(@.productId) || exists(@.amountsOverride[0]) ||
    exists(@.retainedFraction))'
)`;

/** The cost estimate used by list filters and meal data quality. */
export const effectiveMealRecipeCostSql = (
  occurrenceAlias: string,
  recipeAlias: string,
) => {
  const occurrence = sql.identifier(occurrenceAlias);
  const recipe = sql.identifier(recipeAlias);
  return sql`(CASE
    WHEN ${mealRecipeAffectingDecisionsSql(sql`${occurrence}.decisions`)}
      THEN ${occurrence}."decisionTotals" -> 'cost'
    ELSE ${recipe}."totals" -> 'cost'
  END)`;
};
