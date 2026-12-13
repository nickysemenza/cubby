import { optionalAmountFromColumns } from "@cubby/schemas/codec";
import { type RecipeId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  mealNutritionFood,
  mealNutritionOut,
  nutritionMeal,
  type MealNutritionInput,
  type MealNutritionPerson,
} from "@cubby/schemas/meal";
import { rawProductDetail } from "@cubby/schemas/product-raw-read";
import type {
  RecipeDecisions,
  RecipeTotals,
} from "@cubby/schemas/recipe-shared";

import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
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

export async function getMealNutrition(
  db: Database,
  input: MealNutritionInput,
  usdaClient: UsdaFoodBatchPort,
  recipeCosting?: Pick<RecipeCostingService, "computeTotalsWithDecisions">,
) {
  const rows = await getMealNutritionRows(db, input);
  const publicMeals = await publicFieldEnvelopeRows({
    db,
    entity: "meal",
    schema: nutritionMeal,
    rows: rows.meals.map((m) => ({ ...m, id: m.shortcode })),
  });
  const publicMealByCode = new Map(publicMeals.map((m) => [m.id, m]));
  const meals = new Map(
    rows.meals.map((m) => {
      const projected = publicMealByCode.get(
        parseShortcodeFor("meal", m.shortcode),
      );
      if (!projected) throw new Error("Nutrition read produced no public Meal");
      return [m.id, projected] as const;
    }),
  );
  const codes = [
    ...new Set(
      rows.foods.flatMap((row) =>
        row.productId && row.productDeletedAt == null ? [row.productId] : [],
      ),
    ),
  ];
  const selected = await productScaffold.get(
    db,
    codes.map((code) => code.toUpperCase()),
    Object.keys(nutritionProduct.shape),
  );
  const products = await batchEnrichWithFood(
    selected.data.map((row) => nutritionProduct.parse(row)),
    foodLookupParamFromProduct,
    usdaClient,
  );
  const productById = new Map(products.map((p) => [p.id, p]));
  const initialIngredients = await getCostingIngredientsByIDs(db, usdaClient, [
    ...new Set(
      rows.foods.flatMap((row) =>
        row.entry.ingredientId && row.ingredientDeletedAt == null
          ? [row.entry.ingredientId]
          : [],
      ),
    ),
  ]);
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
  const people = new Map<string, MealNutritionPerson>();
  const append = (
    eaterId: string,
    eaterName: string,
    food: typeof mealNutritionFood._output,
  ) => {
    let person = people.get(eaterId);
    if (!person) {
      person = {
        eater: {
          id: parseShortcodeFor("ledgerParty", eaterId),
          name: eaterName,
        },
        totals: aggregateTotals([]),
        hasEstimates: false,
        meals: [],
        foods: [],
      };
      people.set(eaterId, person);
    }
    person.foods.push(food);
  };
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

  for (const p of rows.portions) {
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
        meal: meals.get(p.mealId),
        name: p.name,
        amount,
        mealRecipeId: p.mealRecipeId,
        recipeId: p.recipeId,
        sourceMealId: p.sourceMealId,
        isEstimate: false,
        ...result,
      }),
    );
  }
  for (const row of rows.foods) {
    const e = row.entry;
    const amount = optionalAmountFromColumns(e);
    const common = {
      id: e.id,
      meal: meals.get(e.mealId),
      amount,
      isEstimate: e.isEstimate,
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
        rows.meals.findIndex((m) => meals.get(m.id)?.id === a.meal.id) -
        rows.meals.findIndex((m) => meals.get(m.id)?.id === b.meal.id),
    );
    person.totals = aggregateTotals(person.foods.map((food) => food.totals));
    person.hasEstimates = person.foods.some((food) => food.isEstimate);
    person.meals = [...meals.values()].flatMap((meal) => {
      const foods = person.foods.filter((food) => food.meal.id === meal.id);
      return foods.length
        ? [
            {
              meal,
              totals: aggregateTotals(foods.map((food) => food.totals)),
              hasEstimates: foods.some((food) => food.isEstimate),
            },
          ]
        : [];
    });
  }
  return mealNutritionOut.parse({
    meals: [...meals.values()],
    people: [...people.values()].sort((a, b) =>
      a.eater.name.localeCompare(b.eater.name),
    ),
  });
}
