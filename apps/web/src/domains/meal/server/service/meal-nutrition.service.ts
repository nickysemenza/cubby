import { optionalAmountFromColumns } from "@cubby/schemas/codec";
import type { DiaryHistorySubject } from "@cubby/schemas/diary";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type IngredientId,
  type LedgerPartyId,
  type MealId,
  type ProductShortcode,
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
import type { MealFoodAmount } from "@cubby/schemas/meal-shared";
import { rawProductDetail } from "@cubby/schemas/product-raw-read";
import {
  type RecipeDecisions,
  type RecipeTotals,
} from "@cubby/schemas/recipe-shared";

import { getCostingIngredientsByIDs } from "~/domains/ingredient/server/repo/ingredient-with-food";
import { publicEvidence } from "~/domains/meal/server/repo/evidence";
import {
  getMealNutritionRows,
  refreshedUsdaNutrients,
} from "~/domains/meal/server/repo/food";
import { needsLiveDecisionTotals } from "~/domains/meal/server/repo/helpers";
import {
  effectiveBatchTotalsFor,
  recipeAmountSource,
  yieldBasisFor,
} from "~/domains/meal/server/repo/portions";
import { productScaffold } from "~/domains/product/server/repo/crud";
import { foodLookupParamFromProduct } from "~/domains/product/server/repo/helpers";
import { RecipeCostingService } from "~/domains/recipe/server/repo/recipe-costing";
import {
  batchEnrichWithFood,
  type UsdaFoodBatchPort,
} from "~/domains/usda-food/server/repo/usda-helpers";
import { shiftPlainDate } from "~/lib/household-date";
import {
  calculateFoodAmount,
  type FoodAmountSource,
} from "~/lib/meal-food-nutrition";
import {
  countsAsActualIntake,
  countsAsProjectedIntake,
  createIntakeClock,
  earliestTransition,
  type IntakeClock,
  resolveMealIntake,
} from "~/lib/meal-intake";
import { aggregateTotals, scaleTotals } from "~/lib/nutrition-estimates";
import { productNutritionProvenance } from "~/lib/nutrition-provenance";
import { resolveRecipeServingBounds } from "~/lib/recipe-servings";
import type { Database } from "~/server/db";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import {
  resolveAllPresent,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

const nutritionProduct = rawProductDetail.pick({
  id: true,
  name: true,
  packageForm: true,
  brandName: true,
  price: true,
  // Costing prefers the retained effective price over the manual assignment.
  pricing: true,
  unitMappings: true,
  labelNutrition: true,
  primaryGtin: true,
  fdc_id: true,
});

export type MealNutritionRows = Awaited<
  ReturnType<typeof getMealNutritionRows>
>;
type NutritionMealOut = typeof nutritionMeal._output;

/** Products and Ingredients (with derivation parents) ready for amount math. */
async function loadFoodSources(
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  wanted: {
    productCodes: readonly ProductShortcode[];
    ingredientIds: readonly IngredientId[];
  },
) {
  const productCodes = [...new Set(wanted.productCodes)];
  const ingredientIds = [...new Set(wanted.ingredientIds)];
  const [products, ingredients] = await Promise.all([
    productCodes.length
      ? productScaffold
          .get(
            db,
            productCodes.map((code) => code.toUpperCase()),
            Object.keys(nutritionProduct.shape),
          )
          .then(({ data }) =>
            batchEnrichWithFood(
              data.map((row) => {
                const parsed = nutritionProduct.parse(row);
                return {
                  ...parsed,
                  measuredPrices: parsed.pricing.measuredPrices ?? [],
                  ...(parsed.pricing.averagePrices !== undefined
                    ? { averagePrices: parsed.pricing.averagePrices }
                    : {}),
                };
              }),
              foodLookupParamFromProduct,
              usdaClient,
            ),
          )
      : Promise.resolve([]),
    (async () => {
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
      return [...initialIngredients, ...derivedSources];
    })(),
  ]);
  return {
    productById: new Map(products.map((p) => [p.id, p])),
    ingredientById: new Map(ingredients.map((i) => [i.id, i])),
  };
}

type FoodSources = Awaited<ReturnType<typeof loadFoodSources>>;

/** An Ingredient's amount source, reading through its derivation parent. */
const ingredientAmountSource = (
  source: ReturnType<FoodSources["ingredientById"]["get"]>,
  ingredientById: FoodSources["ingredientById"],
): FoodAmountSource => {
  if (!source) return { kind: "unavailable" };
  const parent =
    source.derivedFromIngredientId &&
    source.yieldFactor != null &&
    source.nutritionMode
      ? ingredientById.get(source.derivedFromIngredientId)
      : undefined;
  return {
    kind: "ingredient",
    ingredient: source,
    ...(parent && source.yieldFactor != null && source.nutritionMode
      ? {
          derivedSource: {
            ingredient: parent,
            yieldFactor: source.yieldFactor,
            nutritionMode: source.nutritionMode,
          },
        }
      : {}),
  };
};

/** The product an Ingredient's calories come from, its parent's when conserved. */
const ingredientNutritionProduct = (
  source: ReturnType<FoodSources["ingredientById"]["get"]>,
  ingredientById: FoodSources["ingredientById"],
) => {
  if (!source) return undefined;
  const parent =
    source.nutritionMode === "conserved" && source.derivedFromIngredientId
      ? ingredientById.get(source.derivedFromIngredientId)
      : undefined;
  const products = (parent ?? source).product;
  return products.length === 1 ? products[0] : undefined;
};

/** Current calories in one amount of a catalog food; null unless fully known. */
export async function currentFoodKcal(
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  subject: DiaryHistorySubject,
  amount: MealFoodAmount,
): Promise<{ lower: number; upper: number | null } | null> {
  const source = await (async (): Promise<FoodAmountSource> => {
    if (subject.kind === "product") {
      const { productById } = await loadFoodSources(db, usdaClient, {
        productCodes: [subject.productId],
        ingredientIds: [],
      });
      const product = productById.get(subject.productId);
      return product ? { kind: "product", product } : { kind: "unavailable" };
    }
    if (subject.kind === "ingredient") {
      const { ingredientById } = await loadFoodSources(db, usdaClient, {
        productCodes: [],
        ingredientIds: [
          await resolveOrThrow(db, "ingredient", subject.ingredientId),
        ],
      });
      return ingredientAmountSource(
        ingredientById.get(subject.ingredientId),
        ingredientById,
      );
    }
    return recipeAmountSource(
      db,
      await resolveOrThrow(db, "recipe", subject.recipeId),
    );
  })();
  const {
    nutrition: { kcal },
    stale,
  } = calculateFoodAmount(amount, source).totals;
  return !stale && kcal.status === "complete"
    ? { lower: kcal.lower, upper: kcal.upper }
    : null;
}

export async function hydrateMealNutritionRows(
  db: Database,
  rows: MealNutritionRows,
  usdaClient: UsdaFoodBatchPort,
  recipeCosting?: Pick<RecipeCostingService, "computeTotalsWithDecisions">,
) {
  const decisionEntries: Array<{
    mealRecipeId: string;
    recipeId: RecipeId;
    decisions: RecipeDecisions;
  }> = [];
  const seenDecisionMealRecipes = new Set<string>();
  // Only occurrences without published totals for their decisions need a
  // live engine call.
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

  // Resolve once for the entire diary window. Keep the logged basis and
  // description even when the current portion table has changed.
  const directIds = [
    ...new Set(
      rows.foods.flatMap(({ entry }) =>
        entry.nutrients?.usda ? [entry.nutrients.usda.food.fdcId] : [],
      ),
    ),
  ];

  const [
    publicMeals,
    { productById, ingredientById },
    computedDecisions,
    currentFoods,
  ] = await Promise.all([
    rows.meals.length
      ? publicFieldEnvelopeRows({
          db,
          entity: "meal",
          schema: nutritionMeal,
          rows: rows.meals.map((m) => ({ ...m, id: m.shortcode })),
        })
      : Promise.resolve([]),
    loadFoodSources(db, usdaClient, {
      productCodes: rows.foods.flatMap((row) =>
        row.productId && row.productDeletedAt == null
          ? [parseShortcodeFor("product", row.productId)]
          : [],
      ),
      ingredientIds: rows.foods.flatMap((row) =>
        row.entry.ingredientId && row.ingredientDeletedAt == null
          ? [row.entry.ingredientId]
          : [],
      ),
    }),
    decisionEntries.length > 0
      ? (
          recipeCosting ?? new RecipeCostingService(db, usdaClient)
        ).computeTotalsWithDecisions(
          decisionEntries.map(({ recipeId, decisions }) => ({
            recipeId,
            decisions,
          })),
        )
      : Promise.resolve(new Map<number, RecipeTotals>()),
    directIds.length
      ? usdaClient
          .findFoodsBatch(directIds.map((fdc_id) => ({ kind: "fdc", fdc_id })))
          .catch(() => {
            // SILENT: a USDA outage must leave the saved nutrient snapshot readable.
            return [];
          })
      : Promise.resolve([]),
  ]);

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

  const decisionTotalsByMealRecipeId = new Map<string, RecipeTotals>();
  decisionEntries.forEach((entry, index) => {
    const totals = computedDecisions.get(index);
    if (totals) decisionTotalsByMealRecipeId.set(entry.mealRecipeId, totals);
  });

  const directById = new Map(
    currentFoods.flatMap((food, index) =>
      food &&
      food.fdc_id === directIds[index] &&
      Object.keys(food.nutritionInfo.nutrientsPer100).length > 0
        ? [[food.fdc_id, food] as const]
        : [],
    ),
  );
  return {
    directById,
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
    const servings = resolveRecipeServingBounds({
      servings: p.recipeServings,
      yield: p.recipeYield,
    });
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
      servings: servings?.lower ?? null,
      servingsUpper: servings?.upper,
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
        nutritionProvenance: { source: "recipe", detail: null, usda: null },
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
      revision: e.updatedAt?.toISOString(),
      evidence: publicEvidence(e.evidence),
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
          nutritionProvenance: productNutritionProvenance(source),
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
      append(
        row.eaterId,
        row.eaterName,
        mealNutritionFood.parse({
          ...common,
          sourceKind: "ingredient",
          ingredientId: row.ingredientId,
          name: row.ingredientName,
          nutritionProvenance: productNutritionProvenance(
            ingredientNutritionProduct(source, ingredientById),
          ),
          ...calculateFoodAmount(
            amount,
            ingredientAmountSource(source, ingredientById),
          ),
        }),
      );
    } else if (e.sourceKind === "manual" && e.nutrients && e.name) {
      const saved = e.nutrients.usda;
      const current = saved && hydrated.directById.get(saved.food.fdcId);
      const { usda, ...nutrients } =
        current && amount && saved && amount.unit === saved.basis.unit
          ? refreshedUsdaNutrients(e.nutrients, current, amount.value)
          : e.nutrients;
      append(
        row.eaterId,
        row.eaterName,
        mealNutritionFood.parse({
          ...common,
          sourceKind: "manual",
          name: e.name,
          nutrients,
          usda,
          nutritionProvenance: usda
            ? {
                source: "usda",
                detail: usda.food.dataTypeLabel,
                usda: usda.food,
              }
            : { source: "manual", detail: null, usda: null },
          ...calculateFoodAmount(amount, {
            kind: "manual",
            nutrients,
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
  const rows = await getMealNutritionRows(db, input, {
    membersOnly: !("mealId" in input),
  });
  const hydrated = await hydrateMealNutritionRows(
    db,
    rows,
    usdaClient,
    recipeCosting,
  );
  return assembleMealNutrition(rows, hydrated, clock);
}

/** Split loaded rows into one nutrition read per Meal date. */
export function nutritionRowsByDate(
  rows: MealNutritionRows,
): Map<string, MealNutritionRows> {
  const byDate = new Map<string, MealNutritionRows>();
  const dateByMealId = new Map<string, string>();
  for (const row of rows.meals) {
    dateByMealId.set(row.id, row.date);
    const day = byDate.get(row.date);
    if (day) day.meals.push(row);
    else byDate.set(row.date, { meals: [row], portions: [], foods: [] });
  }
  const dayOf = (mealId: string) => byDate.get(dateByMealId.get(mealId) ?? "");
  for (const row of rows.portions) dayOf(row.mealId)?.portions.push(row);
  for (const row of rows.foods) dayOf(row.entry.mealId)?.foods.push(row);
  return byDate;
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
  const rows = await getMealNutritionRows(
    db,
    {
      from,
      to,
      ...(memberId == null ? {} : { memberId }),
    },
    { membersOnly: true },
  );
  const hydrated =
    rows.meals.length > 0
      ? await hydrateMealNutritionRows(
          db,
          rows,
          usdaClient,
          options?.recipeCosting,
        )
      : null;

  const rowsByDate = nutritionRowsByDate(rows);

  let day = from;
  while (day <= to) {
    const dayRows = rowsByDate.get(day);
    if (!dayRows || !hydrated) {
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
      result.set(day, assembleMealNutrition(dayRows, hydrated, clock));
    }
    day = shiftPlainDate(day, 1);
  }
  return result;
}
