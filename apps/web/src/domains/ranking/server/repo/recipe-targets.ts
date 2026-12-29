import {
  type LedgerPartyId,
  type RecipeId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { RankingRecipePool } from "@cubby/schemas/ranking";
import { and, eq } from "drizzle-orm";

import type { RankingTarget } from "~/domains/ranking/lib/compute-ranking";
import {
  countsAsActualIntake,
  resolveMealIntake,
  type IntakeClock,
} from "~/lib/meal-intake";
import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  meal,
  mealRecipe,
  mealRecipePortion,
  recipe,
} from "~/server/db/schema";

type Db = Database | DrizzleTransaction;

/** Recipes have no gut rating to anchor them, so a looser prior lets judgements move them further. */
export const RECIPE_PRIOR_ALPHA = 0.5;

export interface RecipePortionRow {
  recipeId: RecipeId;
  recipeShortcode: string;
  recipeName: string;
  mealDate: string;
  mealType: Parameters<typeof resolveMealIntake>[0]["mealType"];
  intakeIntent: Parameters<typeof resolveMealIntake>[0]["intakeIntent"];
  confirmedAt: Date | null;
}

interface RecipePoolEntry {
  recipeId: RecipeId;
  shortcode: string;
  name: string;
  /** Latest meal date the member actually ate it, or null in the `all` pool. */
  lastEatenDate: string | null;
}

/**
 * The member's "tried" pool: recipes with at least one portion that counts as
 * actual intake at the clock (logged, or a planned portion whose mealtime has
 * passed). Skipped and still-future planned portions never qualify.
 */
export function selectTriedRecipes(
  portions: readonly RecipePortionRow[],
  clock: IntakeClock,
): RecipePoolEntry[] {
  const pool = new Map<RecipeId, RecipePoolEntry>();
  for (const portion of portions) {
    const resolved = resolveMealIntake({
      mealDate: portion.mealDate,
      mealType: portion.mealType,
      intakeIntent: portion.intakeIntent,
      confirmedAt: portion.confirmedAt,
      asOf: clock.asOf,
      today: clock.today,
    });
    if (!countsAsActualIntake(resolved.state)) continue;
    const existing = pool.get(portion.recipeId);
    if (!existing || (existing.lastEatenDate ?? "") < portion.mealDate) {
      pool.set(portion.recipeId, {
        recipeId: portion.recipeId,
        shortcode: portion.recipeShortcode,
        name: portion.recipeName,
        lastEatenDate: portion.mealDate,
      });
    }
  }
  return [...pool.values()].toSorted((a, b) =>
    a.shortcode < b.shortcode ? -1 : a.shortcode > b.shortcode ? 1 : 0,
  );
}

export function buildRecipeTargets(
  recipes: readonly RecipePoolEntry[],
): RankingTarget<"recipe">[] {
  return recipes
    .map((entry): RankingTarget<"recipe"> => {
      const shortcode = parseShortcodeFor("recipe", entry.shortcode);
      return {
        id: shortcode,
        internalId: entry.recipeId,
        fitId: shortcode,
        label: entry.name,
        subtitle: null,
        date: entry.lastEatenDate,
        entityRef: shortcode,
        entityKind: "recipe",
        entityName: entry.name,
        setType: null,
        seedRating: null,
        seedTheta: 0,
        alpha: RECIPE_PRIOR_ALPHA,
      };
    })
    .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** A member's recipe pool: tried (eater-scoped intake) or every live Recipe. */
export async function loadRecipeTargets(
  db: Db,
  memberId: LedgerPartyId,
  pool: RankingRecipePool,
  clock: IntakeClock,
): Promise<RankingTarget<"recipe">[]> {
  if (pool === "all") {
    const rows = await repositoryQueries(db)
      .select({ id: recipe.id, shortcode: recipe.shortcode, name: recipe.name })
      .from(recipe)
      .where(notDeleted(recipe));
    return buildRecipeTargets(
      rows.map((row) => ({
        recipeId: row.id,
        shortcode: row.shortcode,
        name: row.name,
        lastEatenDate: null,
      })),
    );
  }
  const portions = await repositoryQueries(db)
    .select({
      recipeId: recipe.id,
      recipeShortcode: recipe.shortcode,
      recipeName: recipe.name,
      mealDate: meal.date,
      mealType: meal.mealType,
      intakeIntent: mealRecipePortion.intakeIntent,
      confirmedAt: mealRecipePortion.confirmedAt,
    })
    .from(mealRecipePortion)
    .innerJoin(
      mealRecipe,
      and(
        eq(mealRecipe.id, mealRecipePortion.mealRecipeId),
        notDeleted(mealRecipe),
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
        eq(mealRecipePortion.ledgerPartyId, memberId),
        notDeleted(mealRecipePortion),
      ),
    );
  return buildRecipeTargets(selectTriedRecipes(portions, clock));
}
