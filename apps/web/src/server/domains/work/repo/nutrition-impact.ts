import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, asc, desc, eq, gte, inArray, lte } from "drizzle-orm";

import { shiftPlainDate } from "~/lib/household-date";
import { createIntakeClock, resolveMealIntake } from "~/lib/meal-intake";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  meal,
  mealRecipe,
  mealRecipePortion,
  recipe,
  recipeSection,
  recipeSectionIngredient,
} from "~/server/db/schema";
import { amountFormatter } from "~/server/generic/entity-report/repo/records";

export type NutritionImpact = {
  recipes: Array<{ id: string; name: string; amount: string }>;
  portions: Array<{ id: string; date: string; mealId: string; name: string }>;
};

/**
 * Possible impact of repairing one ingredient's product evidence. Occurrence
 * decisions can replace a line, so these references are review context rather
 * than a claim that every listed portion's calculated value will change.
 */
export async function nutritionImpact(
  db: Database,
  ingredientId: string,
): Promise<NutritionImpact> {
  const database = getDb(db);
  const matches = and(
    eq(
      recipeSectionIngredient.ingredientId,
      parseEntityId("ingredient", ingredientId),
    ),
    notDeleted(recipeSectionIngredient),
    notDeleted(recipeSection),
    notDeleted(recipe),
  );
  const matchingRecipes = database
    .select({ id: recipe.id })
    .from(recipeSectionIngredient)
    .innerJoin(
      recipeSection,
      eq(recipeSection.id, recipeSectionIngredient.recipeSectionId),
    )
    .innerJoin(recipe, eq(recipe.id, recipeSection.recipeId))
    .where(matches);
  const clock = createIntakeClock();
  const [lines, rows, formatAmount] = await Promise.all([
    database
      .select({
        id: recipe.shortcode,
        name: recipe.name,
        amounts: recipeSectionIngredient.amounts,
        rawLine: recipeSectionIngredient.rawLine,
      })
      .from(recipeSectionIngredient)
      .innerJoin(
        recipeSection,
        eq(recipeSection.id, recipeSectionIngredient.recipeSectionId),
      )
      .innerJoin(recipe, eq(recipe.id, recipeSection.recipeId))
      .where(matches)
      .orderBy(
        asc(recipe.name),
        asc(recipe.shortcode),
        asc(recipeSectionIngredient.id),
      )
      .limit(1000),
    database
      .select({
        id: mealRecipePortion.id,
        date: meal.date,
        mealId: meal.shortcode,
        mealType: meal.mealType,
        name: recipe.name,
        intakeIntent: mealRecipePortion.intakeIntent,
        confirmedAt: mealRecipePortion.confirmedAt,
      })
      .from(mealRecipePortion)
      .innerJoin(
        mealRecipe,
        and(
          eq(mealRecipe.id, mealRecipePortion.mealRecipeId),
          notDeleted(mealRecipe),
          inArray(mealRecipe.recipeId, matchingRecipes),
        ),
      )
      .innerJoin(
        meal,
        and(eq(meal.id, mealRecipePortion.mealId), notDeleted(meal)),
      )
      .innerJoin(
        recipe,
        and(eq(recipe.id, mealRecipe.recipeId), notDeleted(recipe)),
      )
      .where(
        and(
          notDeleted(mealRecipePortion),
          gte(meal.date, shiftPlainDate(clock.today, -89)),
          lte(meal.date, clock.today),
        ),
      )
      .orderBy(
        desc(meal.date),
        desc(mealRecipePortion.createdAt),
        asc(mealRecipePortion.id),
      )
      .limit(4000),
    amountFormatter(),
  ]);
  const recipes = new Map<string, NutritionImpact["recipes"][number]>();
  for (const line of lines) {
    const amount =
      line.amounts.map(formatAmount).join(" / ") ||
      line.rawLine ||
      "Amount unspecified";
    const existing = recipes.get(line.id);
    if (existing) existing.amount += `; ${amount}`;
    else if (recipes.size < 10)
      recipes.set(line.id, { id: line.id, name: line.name, amount });
  }
  const portions = rows.flatMap((row) => {
    const intake = resolveMealIntake({
      mealDate: row.date,
      mealType: row.mealType,
      intakeIntent: row.intakeIntent,
      confirmedAt: row.confirmedAt,
      asOf: clock.asOf,
      today: clock.today,
    });
    return intake.countsAsActual
      ? [
          {
            id: row.id,
            date: row.date,
            mealId: row.mealId,
            name: `${row.name} (${intake.state === "logged" ? "logged" : "assumed eaten"})`,
          },
        ]
      : [];
  });
  return { recipes: [...recipes.values()], portions: portions.slice(0, 10) };
}
