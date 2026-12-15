import { optionalAmountFromColumns } from "@cubby/schemas/codec";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type LedgerPartyId,
  type MealId,
  type RecipeId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  mealNutritionFood,
  mealNutritionOut,
  nutritionMeal,
  type MealNutritionInput,
  type MealNutritionOut,
  type MealNutritionPerson,
} from "@cubby/schemas/meal";
import { rawProductDetail } from "@cubby/schemas/product-raw-read";
import type {
  RecipeDecisions,
  RecipeTotals,
} from "@cubby/schemas/recipe-shared";

import { shiftPlainDate } from "~/lib/household-date";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import {
  countsAsActualIntake,
  countsAsProjectedIntake,
  createIntakeClock,
  earliestTransition,
  type IntakeClock,
  resolveMealIntake,
} from "~/lib/meal-intake";
import { aggregateTotals, scaleTotals } from "~/lib/nutrition-estimates";
import type { Database } from "~/server/db";
import { getCostingIngredientsByIDs } from "~/server/domains/ingredient/repo/ingredient-with-food";
import { getMealNutritionRows } from "~/server/domains/meal/repo/food";
import { needsLiveDecisionTotals } from "~/server/domains/meal/repo/helpers";
import {
  effectiveBatchTotalsFor,
  yieldBasisFor,
} from "~/server/domains/meal/repo/portions";
import { productScaffold } from "~/server/domains/product/repo/crud";
import { foodLookupParamFromProduct } from "~/server/domains/product/repo/helpers";
import { RecipeCostingService } from "~/server/domains/recipe/repo/recipe-costing";
import {
  batchEnrichWithFood,
  type UsdaFoodBatchPort,
} from "~/server/domains/usda-food/repo/usda-helpers";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { resolveAllPresent } from "~/server/generic/shortcode/repo/shortcode-resolver";

const nutritionProduct = rawProductDetail.pick({
  id: true,
  price: true,
  // Costing prefers the retained effective price over the manual assignment.
  pricing: true,
  unitMappings: true,
  labelNutrition: true,
  primaryGtin: true,
  fdc_id: true,
});

type MealNutritionRows = Awaited<ReturnType<typeof getMealNutritionRows>>;
type NutritionMealOut = typeof nutritionMeal._output;

async function hydrateMealNutritionRows(
  db: Database,
  rows: MealNutritionRows,
  usdaClient: UsdaFoodBatchPort,
  recipeCosting?: Pick<RecipeCostingService, "computeTotalsWithDecisions">,
) {
  const publicMeals = rows.meals.length
    ? await publicFieldEnvelopeRows({
        db,
        entity: "meal",
        schema: nutritionMeal,
        rows: rows.meals.map((m) => ({ ...m, id: m.shortcode })),
      })
    : [];
  const publicMealByCode = new Map(publicMeals.map((m) => [m.id, m]));
  const mealsByInternalId = new Map<string, NutritionMealOut>(
    rows.meals.map((m) => {
      const projected = publicMealByCode.get(
        parseShortcodeFor("meal", m.shortcode),
      );
      if (!projected) throw new Error("Nutrition read produced no public Meal");
      return [m.id, projected] as const;
    }),
  );

  const productCodes = [
    ...new Set(
      rows.foods.flatMap((row) =>
        row.productId && row.productDeletedAt == null ? [row.productId] : [],
      ),
    ),
  ];
  const products = productCodes.length
    ? await batchEnrichWithFood(
        (
          await productScaffold.get(
            db,
            productCodes.map((code) => code.toUpperCase()),
            Object.keys(nutritionProduct.shape),
          )
        ).data.map((row) => nutritionProduct.parse(row)),
        foodLookupParamFromProduct,
        usdaClient,
      )
    : [];
  const productById = new Map(products.map((p) => [p.id, p]));

  const ingredientIds = [
    ...new Set(
      rows.foods.flatMap((row) =>
        row.entry.ingredientId && row.ingredientDeletedAt == null
          ? [row.entry.ingredientId]
          : [],
      ),
    ),
  ];
  const initialIngredients = ingredientIds.length
    ? await getCostingIngredientsByIDs(db, usdaClient, ingredientIds)
    : [];
  const loadedIngCodes = new Set(initialIngredients.map((i) => i.id));
  const derivedSourceCodes = [
    ...new Set(
      initialIngredients.flatMap((i) =>
        i.derivedFromIngredientId &&
        !loadedIngCodes.has(i.derivedFromIngredientId)
          ? [i.derivedFromIngredientId]
          : [],
      ),
    ),
  ];
  const derivedSources =
    derivedSourceCodes.length > 0
      ? await getCostingIngredientsByIDs(
          db,
          usdaClient,
          await resolveAllPresent(db, "ingredient", derivedSourceCodes),
        )
      : [];
  const ingredientById = new Map(
    [...initialIngredients, ...derivedSources].map((i) => [i.id, i]),
  );

  const decisionEntries: Array<{
    mealRecipeId: string;
    recipeId: RecipeId;
    decisions: RecipeDecisions;
  }> = [];
  const seenDecisionMealRecipes = new Set<string>();
  // Stored decision totals serve fresh occurrences; only ones the drain has
  // not reached yet pay for a live engine call.
  for (const p of rows.portions) {
    if (
      !seenDecisionMealRecipes.has(p.mealRecipeId) &&
      needsLiveDecisionTotals(p) &&
      p.decisions
    ) {
      seenDecisionMealRecipes.add(p.mealRecipeId);
      decisionEntries.push({
        mealRecipeId: p.mealRecipeId,
        recipeId: p.recipeInternalId,
        decisions: p.decisions,
      });
    }
  }
  const decisionTotalsByMealRecipeId = new Map<string, RecipeTotals>();
  if (decisionEntries.length > 0) {
    const costingService =
      recipeCosting ?? new RecipeCostingService(db, usdaClient);
    const computed = await costingService.computeTotalsWithDecisions(
      decisionEntries.map(({ recipeId, decisions }) => ({
        recipeId,
        decisions,
      })),
    );
    decisionEntries.forEach((entry, index) => {
      const totals = computed.get(index);
      if (totals) decisionTotalsByMealRecipeId.set(entry.mealRecipeId, totals);
    });
  }

  return {
    mealsByInternalId,
    productById,
    ingredientById,
    decisionTotalsByMealRecipeId,
  };
}

type HydratedMealNutrition = Awaited<
  ReturnType<typeof hydrateMealNutritionRows>
>;

export function assembleMealNutrition(
  rows: MealNutritionRows,
  hydrated: HydratedMealNutrition,
  clock: IntakeClock,
): MealNutritionOut {
  const {
    mealsByInternalId,
    productById,
    ingredientById,
    decisionTotalsByMealRecipeId,
  } = hydrated;
  const rawMealByInternalId = new Map(rows.meals.map((m) => [m.id, m]));
  const mealOrder = new Map(
    rows.meals.map((m, index) => [
      mealsByInternalId.get(m.id)?.id ?? m.shortcode,
      index,
    ]),
  );
  const scopedMeals = rows.meals.map((m) => {
    const projected = mealsByInternalId.get(m.id);
    if (!projected) throw new Error("Nutrition read produced no public Meal");
    return projected;
  });

  const effectiveMealTypeFor = (internalMealId: MealId) => {
    const projected = mealsByInternalId.get(internalMealId);
    const raw = rawMealByInternalId.get(internalMealId);
    return (
      (projected ? fieldValueOf(projected.fields.mealType) : null) ??
      raw?.mealType ??
      null
    );
  };

  const people = new Map<string, MealNutritionPerson>();
  const append = (
    eaterId: string,
    eaterName: string,
    food: typeof mealNutritionFood._output,
  ) => {
    let person = people.get(eaterId);
    if (!person) {
      const empty = aggregateTotals([]);
      person = {
        eater: {
          id: parseShortcodeFor("ledgerParty", eaterId),
          name: eaterName,
        },
        totals: empty,
        projectedTotals: empty,
        hasEstimates: false,
        projectedHasEstimates: false,
        nextTransitionAt: null,
        meals: [],
        foods: [],
      };
      people.set(eaterId, person);
    }
    person.foods.push(food);
  };

  for (const p of rows.portions) {
    const meal = mealsByInternalId.get(p.mealId);
    const rawMeal = rawMealByInternalId.get(p.mealId);
    if (!meal || !rawMeal) continue;
    const intake = resolveMealIntake({
      mealDate: rawMeal.date,
      mealType: effectiveMealTypeFor(p.mealId),
      intakeIntent: p.intakeIntent,
      confirmedAt: p.confirmedAt,
      asOf: clock.asOf,
      today: clock.today,
    });
    const amount = p.amount;
    const decisionTotals = decisionTotalsByMealRecipeId.get(p.mealRecipeId);
    const batch = decisionTotals
      ? scaleTotals(decisionTotals, p.scale)
      : effectiveBatchTotalsFor(p);
    const result = calculateFoodAmount(amount, {
      kind: "recipe",
      batch,
      yieldBasis: yieldBasisFor(
        p.actualYieldGrams,
        p.estimatedYieldGrams,
        p.recipeYield,
        p.scale,
      ),
      recipeYield: p.recipeYield,
      servings: p.recipeServings,
      scale: p.scale,
    });
    append(
      p.eaterId,
      p.eaterName,
      mealNutritionFood.parse({
        sourceKind: "recipe",
        meal,
        name: p.name,
        amount,
        mealRecipeId: p.mealRecipeId,
        recipeId: p.recipeId,
        sourceMealId: p.sourceMealId,
        isEstimate: false,
        intakeState: intake.state,
        intakeIntent: intake.intent,
        intakeSource: intake.source,
        nextTransitionAt: intake.nextTransitionAt,
        ...result,
      }),
    );
  }

  for (const row of rows.foods) {
    const e = row.entry;
    const meal = mealsByInternalId.get(e.mealId);
    const rawMeal = rawMealByInternalId.get(e.mealId);
    if (!meal || !rawMeal) continue;
    const intake = resolveMealIntake({
      mealDate: rawMeal.date,
      mealType: effectiveMealTypeFor(e.mealId),
      intakeIntent: e.intakeIntent,
      asOf: clock.asOf,
      today: clock.today,
    });
    const amount = optionalAmountFromColumns(e);
    const common = {
      id: e.id,
      meal,
      amount,
      isEstimate: e.isEstimate,
      intakeState: intake.state,
      intakeIntent: intake.intent,
      intakeSource: intake.source,
      nextTransitionAt: intake.nextTransitionAt,
    };
    if (e.sourceKind === "product" && row.productId && row.productName) {
      const source =
        row.productDeletedAt == null
          ? productById.get(parseShortcodeFor("product", row.productId))
          : undefined;
      append(
        row.eaterId,
        row.eaterName,
        mealNutritionFood.parse({
          ...common,
          sourceKind: "product",
          productId: row.productId,
          name: row.productName,
          ...calculateFoodAmount(
            amount,
            source
              ? { kind: "product", product: source }
              : { kind: "unavailable" },
          ),
        }),
      );
    } else if (
      e.sourceKind === "ingredient" &&
      row.ingredientId &&
      row.ingredientName
    ) {
      const source =
        row.ingredientDeletedAt == null
          ? ingredientById.get(
              parseShortcodeFor("ingredient", row.ingredientId),
            )
          : undefined;
      const derivedParent =
        source?.derivedFromIngredientId &&
        source.yieldFactor != null &&
        source.nutritionMode
          ? ingredientById.get(source.derivedFromIngredientId)
          : undefined;
      append(
        row.eaterId,
        row.eaterName,
        mealNutritionFood.parse({
          ...common,
          sourceKind: "ingredient",
          ingredientId: row.ingredientId,
          name: row.ingredientName,
          ...calculateFoodAmount(
            amount,
            source
              ? {
                  kind: "ingredient",
                  ingredient: source,
                  ...(derivedParent &&
                  source.yieldFactor != null &&
                  source.nutritionMode
                    ? {
                        derivedSource: {
                          ingredient: derivedParent,
                          yieldFactor: source.yieldFactor,
                          nutritionMode: source.nutritionMode,
                        },
                      }
                    : {}),
                }
              : { kind: "unavailable" },
          ),
        }),
      );
    } else if (e.sourceKind === "manual" && e.nutrients && e.name) {
      append(
        row.eaterId,
        row.eaterName,
        mealNutritionFood.parse({
          ...common,
          sourceKind: "manual",
          name: e.name,
          nutrients: e.nutrients,
          ...calculateFoodAmount(amount, {
            kind: "manual",
            nutrients: e.nutrients,
          }),
        }),
      );
    }
  }

  for (const person of people.values()) {
    person.foods.sort(
      (a, b) =>
        (mealOrder.get(a.meal.id) ?? 0) - (mealOrder.get(b.meal.id) ?? 0),
    );
    const actualFoods = person.foods.filter((food) =>
      countsAsActualIntake(food.intakeState),
    );
    const projectedFoods = person.foods.filter((food) =>
      countsAsProjectedIntake(food.intakeState),
    );
    person.totals = aggregateTotals(actualFoods.map((food) => food.totals));
    person.projectedTotals = aggregateTotals(
      projectedFoods.map((food) => food.totals),
    );
    person.hasEstimates = actualFoods.some((food) => food.isEstimate);
    person.projectedHasEstimates = projectedFoods.some(
      (food) => food.isEstimate,
    );
    person.nextTransitionAt = earliestTransition(
      person.foods.map((food) => food.nextTransitionAt),
    );
    person.meals = scopedMeals.flatMap((meal) => {
      const foods = person.foods.filter((food) => food.meal.id === meal.id);
      if (foods.length === 0) return [];
      const actualMealFoods = foods.filter((food) =>
        countsAsActualIntake(food.intakeState),
      );
      const projectedMealFoods = foods.filter((food) =>
        countsAsProjectedIntake(food.intakeState),
      );
      return [
        {
          meal,
          totals: aggregateTotals(actualMealFoods.map((food) => food.totals)),
          projectedTotals: aggregateTotals(
            projectedMealFoods.map((food) => food.totals),
          ),
          hasEstimates: actualMealFoods.some((food) => food.isEstimate),
          projectedHasEstimates: projectedMealFoods.some(
            (food) => food.isEstimate,
          ),
          nextTransitionAt: earliestTransition(
            foods.map((food) => food.nextTransitionAt),
          ),
        },
      ];
    });
  }

  const sortedPeople = [...people.values()].sort((a, b) =>
    a.eater.name.localeCompare(b.eater.name),
  );
  return mealNutritionOut.parse({
    asOf: clock.asOf,
    nextTransitionAt: earliestTransition(
      sortedPeople.map((person) => person.nextTransitionAt),
    ),
    meals: scopedMeals,
    people: sortedPeople,
  });
}

export async function getMealNutrition(
  db: Database,
  input: MealNutritionInput,
  usdaClient: UsdaFoodBatchPort,
  recipeCosting?: Pick<RecipeCostingService, "computeTotalsWithDecisions">,
  asOf?: Date,
): Promise<MealNutritionOut> {
  const clock = createIntakeClock(asOf);
  const rows = await getMealNutritionRows(db, input);
  const hydrated = await hydrateMealNutritionRows(
    db,
    rows,
    usdaClient,
    recipeCosting,
  );
  return assembleMealNutrition(rows, hydrated, clock);
}

/**
 * Batched range read for coaching and multi-day analysis: loads meals,
 * portions, direct foods, products, ingredients, and live decision totals once
 * across `[from, to]` (inclusive) under a single `asOf` instant, returning one
 * `MealNutritionOut` per calendar date in ascending order.
 */
export async function getNutritionRange(
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  from: string,
  to: string,
  options?: {
    asOf?: Date;
    memberId?: LedgerPartyId;
    recipeCosting?: Pick<RecipeCostingService, "computeTotalsWithDecisions">;
  },
): Promise<Map<string, MealNutritionOut>> {
  const result = new Map<string, MealNutritionOut>();
  if (from > to) return result;

  const clock = createIntakeClock(options?.asOf);
  const memberId = options?.memberId;
  const rows = await getMealNutritionRows(db, {
    from,
    to,
    ...(memberId == null ? {} : { memberId }),
  });
  const hydrated =
    rows.meals.length > 0
      ? await hydrateMealNutritionRows(
          db,
          rows,
          usdaClient,
          options?.recipeCosting,
        )
      : null;

  const mealsByDate = new Map<string, MealNutritionRows["meals"]>();
  const dateByMealId = new Map<string, string>();
  for (const m of rows.meals) {
    dateByMealId.set(m.id, m.date);
    const list = mealsByDate.get(m.date);
    if (list) list.push(m);
    else mealsByDate.set(m.date, [m]);
  }

  const portionsByDate = new Map<string, MealNutritionRows["portions"]>();
  for (const portion of rows.portions) {
    const date = dateByMealId.get(portion.mealId);
    if (!date) continue;
    const list = portionsByDate.get(date);
    if (list) list.push(portion);
    else portionsByDate.set(date, [portion]);
  }

  const foodsByDate = new Map<string, MealNutritionRows["foods"]>();
  for (const food of rows.foods) {
    const date = dateByMealId.get(food.entry.mealId);
    if (!date) continue;
    const list = foodsByDate.get(date);
    if (list) list.push(food);
    else foodsByDate.set(date, [food]);
  }

  let day = from;
  while (day <= to) {
    const dayMeals = mealsByDate.get(day);
    if (!dayMeals || dayMeals.length === 0 || !hydrated) {
      result.set(
        day,
        mealNutritionOut.parse({
          asOf: clock.asOf,
          nextTransitionAt: null,
          meals: [],
          people: [],
        }),
      );
    } else {
      result.set(
        day,
        assembleMealNutrition(
          {
            meals: dayMeals,
            portions: portionsByDate.get(day) ?? [],
            foods: foodsByDate.get(day) ?? [],
          },
          hydrated,
          clock,
        ),
      );
    }
    day = shiftPlainDate(day, 1);
  }
  return result;
}
