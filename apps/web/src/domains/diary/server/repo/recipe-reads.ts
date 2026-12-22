import { optionalAmountFromColumns } from "@cubby/schemas/codec";
import type { DiaryRecentPreparation } from "@cubby/schemas/diary";
import {
  type LedgerPartyId,
  type MealShortcode,
  parseShortcodeFor,
  type RecipeId,
  type RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { MealType } from "@cubby/schemas/meal-classification";
import type { MealFoodAmount } from "@cubby/schemas/meal-shared";
import {
  type RecipeYield,
  type StoredRecipeTotals,
} from "@cubby/schemas/recipe-shared";
import { and, desc, eq, gte, inArray, isNull, lte, ne, or } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import {
  batchTotalsFor,
  yieldBasisFor,
} from "~/domains/meal/server/repo/portions";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import { type IntakeClock, resolveMealIntake } from "~/lib/meal-intake";
import { recipeYieldGramRange } from "~/lib/preparation-yield";
import { safeConvertAmount } from "~/lib/recipe-costing";
import { resolveRecipeServingBounds } from "~/lib/recipe-servings";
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

/** Hard cap on portions a suggestion read scans; the window keeps it far below. */
const MAX_RECIPE_ROWS = 4000;

/** The recipe facts a suggestion shows beside a person's own history. */
interface DiaryRecipeFacts {
  recipeId: RecipeShortcode;
  name: string;
  servings: number | null;
  servingsUpper?: number;
  yieldGrams: number | null;
  yieldGramsUpper?: number;
  kcalPerServing: number | null;
  kcalPerServingUpper?: number;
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
  const servings = resolveRecipeServingBounds(row);
  const yieldGrams = recipeYieldGramRange(row.yield);
  const {
    nutrition: { kcal },
    stale,
  } = batchTotalsFor(row.totals, row.totalsComputedAt, 1);
  // Quick Log needs a current, complete estimate to suggest calories.
  const estimate =
    servings && !stale && kcal.status === "complete"
      ? {
          lower: kcal.lower / (servings.upper ?? servings.lower),
          upper: (kcal.upper ?? kcal.lower) / servings.lower,
        }
      : null;
  return {
    recipeId: parseShortcodeFor("recipe", row.shortcode),
    name: row.name,
    servings: servings?.lower ?? null,
    ...(servings?.upper != null ? { servingsUpper: servings.upper } : {}),
    yieldGrams: yieldGrams?.lower ?? null,
    ...(yieldGrams?.upper != null ? { yieldGramsUpper: yieldGrams.upper } : {}),
    kcalPerServing: estimate?.lower ?? null,
    ...(estimate && estimate.upper !== estimate.lower
      ? { kcalPerServingUpper: estimate.upper }
      : {}),
  };
}

/** Recipes cooked or planned on meals dated `[from, to]`, newest first. */
export async function readMealRecipeRows(
  db: Database,
  params: { from: string; to: string; mealType?: MealType },
): Promise<{ recipeId: RecipeShortcode; name: string; date: string }[]> {
  const rows = await getDb(db)
    .select({
      recipeId: recipe.shortcode,
      name: recipe.name,
      date: meal.date,
    })
    .from(mealRecipe)
    .innerJoin(
      meal,
      and(
        eq(mealRecipe.mealId, meal.id),
        notDeleted(meal),
        gte(meal.date, params.from),
        lte(meal.date, params.to),
        params.mealType ? eq(meal.mealType, params.mealType) : undefined,
      ),
    )
    .innerJoin(
      recipe,
      and(eq(mealRecipe.recipeId, recipe.id), notDeleted(recipe)),
    )
    .where(notDeleted(mealRecipe))
    .orderBy(desc(meal.date), desc(mealRecipe.createdAt))
    .limit(MAX_RECIPE_ROWS);
  return rows.map((row) => ({
    ...row,
    recipeId: parseShortcodeFor("recipe", row.recipeId),
  }));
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

const roundRemaining = (value: number, precision: number) =>
  Math.max(0, Math.floor(value * precision + 1e-6) / precision);

type Bounds = { lower: number; upper: number };

const remainingInBasis = (
  basis: Bounds | null,
  otherShare: Bounds,
  used: number,
  precision: number,
): Bounds | null =>
  basis && {
    lower: roundRemaining(
      basis.lower * (1 - otherShare.upper) - used,
      precision,
    ),
    upper: roundRemaining(
      basis.upper * (1 - otherShare.lower) - used,
      precision,
    ),
  };

const addPortionShare = (
  total: Bounds,
  used: number,
  basis: Bounds | null,
): Bounds =>
  used > 0 && basis
    ? {
        lower: total.lower + used / basis.upper,
        upper: total.upper + used / basis.lower,
      }
    : total;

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
}):
  | (Pick<
      DiaryRecentPreparation,
      "remainingGrams" | "remainingServings" | "totalYieldGrams"
    > & {
      totalYieldGramsUpper?: number;
      remainingGramsUpper?: number;
      remainingServingsUpper?: number;
    })
  | null {
  const yieldBasis = yieldBasisFor(
    batch.actualYieldGrams,
    batch.estimatedYieldGrams,
    batch.recipeYield,
    batch.scale,
  );
  const weight =
    yieldBasis.lowerGrams != null && yieldBasis.lowerGrams > 0
      ? {
          lower: yieldBasis.lowerGrams,
          upper: yieldBasis.upperGrams ?? yieldBasis.lowerGrams,
        }
      : null;
  const totalYieldGrams = weight?.lower ?? null;
  const totalYield = {
    totalYieldGrams,
    ...(weight && weight.upper !== weight.lower
      ? { totalYieldGramsUpper: weight.upper }
      : {}),
  };
  const unknown = {
    remainingGrams: null,
    remainingServings: null,
    ...totalYield,
  };
  const servings = resolveRecipeServingBounds({
    servings: batch.servings,
    yield: batch.recipeYield,
  });
  const scaledServings =
    servings && batch.scale > 0
      ? {
          lower: servings.lower * batch.scale,
          upper: (servings.upper ?? servings.lower) * batch.scale,
        }
      : null;
  const source = {
    kind: "recipe" as const,
    batch: batchTotalsFor(batch.totals, batch.totalsComputedAt, batch.scale),
    yieldBasis,
    recipeYield: batch.recipeYield,
    servings: servings?.lower ?? null,
    servingsUpper: servings?.upper,
    scale: batch.scale,
  };
  let usedGrams = batch.sharedGrams;
  let usedServings = 0;
  const otherShare = { lower: 0, upper: 0 };
  for (const amount of batch.portions) {
    if (!amount) return unknown;
    const gram = safeConvertAmount(amount, [], "weight");
    if (gram.isOk()) {
      usedGrams += gram.value.value;
      continue;
    }
    if (scaledServings && /^servings?$/i.test(amount.unit)) {
      usedServings += amount.value;
      continue;
    }
    const { batchShare } = calculateFoodAmount(amount, source);
    if (batchShare.status !== "complete") return unknown;
    otherShare.lower += batchShare.lower;
    otherShare.upper += batchShare.upper ?? batchShare.lower;
  }
  if (usedGrams > 0 && !weight) return unknown;
  // Subtract quantities in the output unit directly, so one serving from a
  // batch of 4–6 leaves 3–5 rather than combining opposite batch endpoints.
  const grams = remainingInBasis(
    weight,
    addPortionShare(otherShare, usedServings, scaledServings),
    usedGrams,
    1,
  );
  const servingsLeft = remainingInBasis(
    scaledServings,
    addPortionShare(otherShare, usedGrams, weight),
    usedServings,
    100,
  );
  if (otherShare.lower >= 1 || grams?.upper === 0 || servingsLeft?.upper === 0)
    return null;
  return {
    ...totalYield,
    remainingGrams: grams?.lower || null,
    remainingServings: servingsLeft?.lower || null,
    ...(grams && grams.upper > grams.lower
      ? { remainingGramsUpper: grams.upper }
      : {}),
    ...(servingsLeft && servingsLeft.upper > servingsLeft.lower
      ? { remainingServingsUpper: servingsLeft.upper }
      : {}),
  };
}

/** Follow explicit forks only. Fetch each generation together and stop at missing parents. */
export async function readRecipeBases(db: Database, ids: readonly RecipeId[]) {
  const nodes = new Map<
    RecipeId,
    { code: RecipeShortcode; parent: RecipeId | null }
  >();
  let pending = [...new Set(ids)];
  while (pending.length) {
    const generation = await getDb(db)
      .select({
        id: recipe.id,
        code: recipe.shortcode,
        parent: recipe.forkedFromRecipeId,
      })
      .from(recipe)
      .where(and(inArray(recipe.id, pending), notDeleted(recipe)));
    for (const row of generation) {
      nodes.set(row.id, {
        code: parseShortcodeFor("recipe", row.code),
        parent: row.parent,
      });
    }
    pending = [
      ...new Set(
        generation.flatMap(({ parent }) =>
          parent && !nodes.has(parent) ? [parent] : [],
        ),
      ),
    ];
  }
  const bases = new Map<RecipeId, RecipeShortcode>();
  for (const id of ids) {
    const seen = new Set<RecipeId>();
    let current = id;
    while (!seen.has(current)) {
      seen.add(current);
      const node = nodes.get(current);
      if (!node) break;
      if (!node.parent || !nodes.has(node.parent)) {
        bases.set(id, node.code);
        break;
      }
      current = node.parent;
    }
  }
  return bases;
}

/** All open cooks with food left in the suggestion window, newest first. */
export async function readRecentPreparations(
  db: Database,
  params: { recipeIds: readonly RecipeId[]; from: string; to: string },
): Promise<Map<RecipeId, DiaryRecentPreparation[]>> {
  const found = new Map<RecipeId, DiaryRecentPreparation[]>();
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
    .orderBy(desc(meal.date), desc(mealRecipe.createdAt), desc(mealRecipe.id));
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
    const remaining = remainingOf({
      ...batch,
      portions: (amounts[batch.id] ?? []).map((row) =>
        optionalAmountFromColumns(row.portion),
      ),
    });
    if (remaining) {
      const cooks = found.get(batch.recipeId) ?? [];
      cooks.push({
        mealRecipeId: batch.id,
        mealId: parseShortcodeFor("meal", batch.mealShortcode),
        cookedOn: batch.cookedOn,
        ...remaining,
      });
      found.set(batch.recipeId, cooks);
    }
  }
  return found;
}
