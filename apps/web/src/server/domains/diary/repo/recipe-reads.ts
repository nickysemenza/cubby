import { optionalAmountFromColumns } from "@cubby/schemas/codec";
import type { DiaryRecentPreparation } from "@cubby/schemas/diary";
import {
  type LedgerPartyId,
  type MealShortcode,
  parseShortcodeFor,
  type RecipeId,
  type RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { MealFoodAmount } from "@cubby/schemas/meal-shared";
import {
  resolveRecipeServingValue,
  type RecipeYield,
  type StoredRecipeTotals,
} from "@cubby/schemas/recipe-shared";
import { and, desc, eq, gte, inArray, isNull, lte, ne, or } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import { type IntakeClock, resolveMealIntake } from "~/lib/meal-intake";
import { recipeYieldGrams } from "~/lib/preparation-yield";
import type { ServingObservation } from "~/lib/usual-serving";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  meal,
  mealRecipe,
  mealRecipePortion,
  recipe,
} from "~/server/db/schema";
import {
  batchTotalsFor,
  yieldBasisFor,
} from "~/server/domains/meal/repo/portions";

/** Hard cap on portions a suggestion read scans; the window keeps it far below. */
const MAX_RECIPE_ROWS = 4000;

/** The recipe facts a suggestion shows beside a person's own history. */
interface DiaryRecipeFacts {
  recipeId: RecipeShortcode;
  name: string;
  servings: number | null;
  yieldGrams: number | null;
  kcalPerServing: number | null;
}

/** One recipe portion addressed to a person, resolved at one clock. */
export interface DiaryRecipeRow extends ServingObservation {
  recipeRowId: RecipeId;
  recipe: DiaryRecipeFacts;
  mealId: MealShortcode;
}

function recipeFacts(row: {
  shortcode: string;
  name: string;
  servings: number | null;
  yield: RecipeYield | null;
  totals: StoredRecipeTotals | null;
  totalsComputedAt: Date | null;
}): DiaryRecipeFacts {
  const servings = resolveRecipeServingValue(row);
  const kcal = batchTotalsFor(row.totals, row.totalsComputedAt, 1).nutrition
    .kcal;
  return {
    recipeId: parseShortcodeFor("recipe", row.shortcode),
    name: row.name,
    servings,
    yieldGrams: recipeYieldGrams(row.yield),
    // A partial sum would read as a low-calorie dish, so only full coverage counts.
    kcalPerServing:
      servings && kcal.status === "complete" ? kcal.lower / servings : null,
  };
}

/** A person's live recipe portions on meals dated `[from, to]`, newest first. */
export async function readPersonRecipeRows(
  db: Database,
  params: {
    ledgerPartyId: LedgerPartyId;
    from: string;
    to: string;
    clock: IntakeClock;
  },
): Promise<DiaryRecipeRow[]> {
  const rows = await getDb(db)
    .select({
      portion: mealRecipePortion,
      mealShortcode: meal.shortcode,
      date: meal.date,
      mealType: meal.mealType,
      recipe: {
        id: recipe.id,
        shortcode: recipe.shortcode,
        name: recipe.name,
        servings: recipe.servings,
        yield: recipe.yield,
        totals: recipe.totals,
        totalsComputedAt: recipe.totalsComputedAt,
      },
    })
    .from(mealRecipePortion)
    .innerJoin(
      meal,
      and(
        eq(mealRecipePortion.mealId, meal.id),
        notDeleted(meal),
        gte(meal.date, params.from),
        lte(meal.date, params.to),
      ),
    )
    .innerJoin(
      mealRecipe,
      and(
        eq(mealRecipePortion.mealRecipeId, mealRecipe.id),
        notDeleted(mealRecipe),
      ),
    )
    .innerJoin(
      recipe,
      and(eq(mealRecipe.recipeId, recipe.id), notDeleted(recipe)),
    )
    .where(
      and(
        eq(mealRecipePortion.ledgerPartyId, params.ledgerPartyId),
        notDeleted(mealRecipePortion),
      ),
    )
    .orderBy(desc(meal.date), desc(mealRecipePortion.createdAt))
    .limit(MAX_RECIPE_ROWS);
  const facts = new Map<RecipeId, DiaryRecipeFacts>();
  return rows.map((row) => {
    let shared = facts.get(row.recipe.id);
    if (!shared) {
      shared = recipeFacts(row.recipe);
      facts.set(row.recipe.id, shared);
    }
    return {
      recipeRowId: row.recipe.id,
      recipe: shared,
      mealId: parseShortcodeFor("meal", row.mealShortcode),
      date: row.date,
      mealType: row.mealType,
      amount: optionalAmountFromColumns(row.portion),
      intakeState: resolveMealIntake({
        mealDate: row.date,
        mealType: row.mealType,
        intakeIntent: row.portion.intakeIntent,
        confirmedAt: row.portion.confirmedAt,
        asOf: params.clock.asOf,
        today: params.clock.today,
      }).state,
      createdAt: row.portion.createdAt,
    };
  });
}

const floorTo = (value: number, step: number) =>
  Math.floor(value / step + 1e-9) * step;

/**
 * What a batch still has to give. Planned portions count as spoken for, so a
 * default taken from here never asks the writer to over-allocate. Null grams
 * and servings mean the batch is open but its weight or a portion's share is
 * unknown; null overall means nothing is left.
 */
function remainingOf(batch: {
  scale: number;
  sharedGrams: number;
  estimatedYieldGrams: number | null;
  actualYieldGrams: number | null;
  recipeYield: RecipeYield | null;
  servings: number | null;
  totals: StoredRecipeTotals | null;
  totalsComputedAt: Date | null;
  portions: readonly (MealFoodAmount | null)[];
}): Pick<
  DiaryRecentPreparation,
  "remainingGrams" | "remainingServings" | "totalYieldGrams"
> | null {
  const yieldBasis = yieldBasisFor(
    batch.actualYieldGrams,
    batch.estimatedYieldGrams,
    batch.recipeYield,
    batch.scale,
  );
  const totalYieldGrams =
    yieldBasis.upperGrams == null ? yieldBasis.lowerGrams : null;
  const unknown = {
    remainingGrams: null,
    remainingServings: null,
    totalYieldGrams,
  };
  let taken = 0;
  if (batch.sharedGrams > 0) {
    if (totalYieldGrams == null) return unknown;
    taken += batch.sharedGrams / totalYieldGrams;
  }
  const source = {
    kind: "recipe" as const,
    batch: batchTotalsFor(batch.totals, batch.totalsComputedAt, batch.scale),
    yieldBasis,
    recipeYield: batch.recipeYield,
    servings: batch.servings,
    scale: batch.scale,
  };
  for (const amount of batch.portions) {
    const { batchShare } = calculateFoodAmount(amount, source);
    if (
      batchShare.status !== "complete" ||
      (batchShare.upper != null && batchShare.upper !== batchShare.lower)
    )
      return unknown;
    taken += batchShare.lower;
  }
  const share = 1 - taken;
  if (share <= 1e-6) return null;
  const servings = resolveRecipeServingValue({
    servings: batch.servings,
    yield: batch.recipeYield,
  });
  const remainingGrams =
    totalYieldGrams == null ? null : Math.floor(totalYieldGrams * share + 1e-6);
  const remainingServings =
    servings == null ? null : floorTo(servings * batch.scale * share, 0.01);
  if (remainingGrams === 0 || remainingServings === 0) return null;
  return {
    remainingGrams,
    remainingServings:
      remainingServings == null ? null : Number(remainingServings.toFixed(2)),
    totalYieldGrams,
  };
}

/** Each recipe's newest open batch cooked in `[from, to]` that has food left. */
export async function readRecentPreparations(
  db: Database,
  params: { recipeIds: readonly RecipeId[]; from: string; to: string },
): Promise<Map<RecipeId, DiaryRecentPreparation>> {
  const found = new Map<RecipeId, DiaryRecentPreparation>();
  if (params.recipeIds.length === 0) return found;
  const batches = await getDb(db)
    .select({
      id: mealRecipe.id,
      recipeId: mealRecipe.recipeId,
      mealShortcode: meal.shortcode,
      cookedOn: meal.date,
      scale: mealRecipe.scale,
      sharedGrams: mealRecipe.sharedGrams,
      estimatedYieldGrams: mealRecipe.estimatedYieldGrams,
      actualYieldGrams: mealRecipe.actualYieldGrams,
      recipeYield: recipe.yield,
      servings: recipe.servings,
      totals: recipe.totals,
      totalsComputedAt: recipe.totalsComputedAt,
    })
    .from(mealRecipe)
    .innerJoin(
      meal,
      and(
        eq(mealRecipe.mealId, meal.id),
        notDeleted(meal),
        gte(meal.date, params.from),
        lte(meal.date, params.to),
      ),
    )
    .innerJoin(
      recipe,
      and(eq(mealRecipe.recipeId, recipe.id), notDeleted(recipe)),
    )
    .where(
      and(
        inArray(mealRecipe.recipeId, [...params.recipeIds]),
        notDeleted(mealRecipe),
        isNull(mealRecipe.closedAt),
      ),
    )
    .orderBy(desc(meal.date), desc(mealRecipe.createdAt));
  if (batches.length === 0) return found;
  const portions = await getDb(db)
    .select({ portion: mealRecipePortion })
    .from(mealRecipePortion)
    .where(
      and(
        inArray(
          mealRecipePortion.mealRecipeId,
          batches.map((batch) => batch.id),
        ),
        notDeleted(mealRecipePortion),
        or(
          isNull(mealRecipePortion.intakeIntent),
          ne(mealRecipePortion.intakeIntent, "skipped"),
        ),
      ),
    );
  const amounts = groupBy(portions, (row) => row.portion.mealRecipeId);
  for (const batch of batches) {
    if (found.has(batch.recipeId)) continue;
    const remaining = remainingOf({
      ...batch,
      portions: (amounts[batch.id] ?? []).map((row) =>
        optionalAmountFromColumns(row.portion),
      ),
    });
    if (remaining)
      found.set(batch.recipeId, {
        mealRecipeId: batch.id,
        mealId: parseShortcodeFor("meal", batch.mealShortcode),
        cookedOn: batch.cookedOn,
        ...remaining,
      });
  }
  return found;
}
