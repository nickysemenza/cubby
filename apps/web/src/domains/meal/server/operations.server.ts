import type {
  AggregatedNeed,
  BlockedSubRecipe,
  DecisionNode,
} from "@cubby/schemas/availability";
import type {
  MealPreparationNutritionDetail,
  SaveMealRecipePreparationInput,
  SetMealIntakeIntentInput,
  mealAddRecipeInput,
  mealStockInput,
  MealStockOut,
  shoppingListInput,
  mealRecipeIdInput,
  mealUpdateRecipeInput,
  ShoppingListContribution,
  ShoppingListItem,
} from "@cubby/schemas/meal";
import { upcomingMealSummaryOut } from "@cubby/schemas/meal";
import {
  contributesToShoppingList,
  mealKindSchema,
  MEAL_KIND_LABELS,
} from "@cubby/schemas/meal-classification";
import {
  type NutritionTotals,
  type NutritionTotalsPartial,
} from "@cubby/schemas/nutrition";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import type { z } from "zod";

import { logMealTx } from "~/domains/diary/server/repo/log-meal";
import { compactEstimateValue as compactValue } from "~/domains/diary/server/service/diary.service";
import { mealAllocationStart } from "~/domains/meal/meal-search";
import {
  type addRecipeNutritionDetail,
  type dailyIntakeInput,
  type mealCopyRangeInput,
  type mealDuplicateInput,
  mealContract,
} from "~/domains/meal/meal.contract";
import { copyMealRange, duplicateMeal } from "~/domains/meal/server/repo/copy";
import {
  addRecipeToMeal,
  getMealsByDateRange,
  getUpcomingMealSummary,
  removeMealRecipe,
  requireMeal,
  updateMeal,
  updateMealRecipe,
} from "~/domains/meal/server/repo/crud";
import { readMealById } from "~/domains/meal/server/repo/crud";
import {
  saveMealFood,
  saveMealFoods,
  removeMealFood,
  resolveUsdaSources,
  setMealFoodIntakeIntent,
} from "~/domains/meal/server/repo/food";
import { linkMealRestaurant } from "~/domains/meal/server/repo/link-restaurant";
import { readMealPhotoShelfContext } from "~/domains/meal/server/repo/photo-shelf-context";
import {
  getMealPreparations,
  saveMealRecipePreparation,
  setMealRecipePortionIntakeIntent,
} from "~/domains/meal/server/repo/portions";
import {
  applyEntryChange,
  previewEntryChange,
} from "~/domains/meal/server/service/entry-change.service";
import {
  compactEntry,
  compactTotals,
  macroKeys,
  readIntakeRange,
} from "~/domains/meal/server/service/meal-entry-read.service";
import { getMealNutrition } from "~/domains/meal/server/service/meal-nutrition.service";
import { presentMealStock } from "~/domains/meal/server/service/meal-stock.service";
import type {
  AvailabilityService,
  PlannedLine,
} from "~/domains/recipe/server/service/availability.service";
import { householdLocalDate } from "~/lib/household-date";
import { countsAsActualIntake } from "~/lib/meal-intake";
import {
  inStockOrder,
  shoppingMembership,
  shoppingPurchaseCostInputs,
} from "~/lib/meal-shopping-rules";
import { computeDualCost } from "~/lib/quantity-presentation-core";
import type { Database } from "~/server/db";
import {
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { readPublicEntityRows } from "~/server/generic/derived/service/public-read";
import { bindShortcodeResolver } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

const mealShortcodes = bindShortcodeResolver("meal");

type MealMutationContext = {
  db: Database;
  actorContext: Parameters<typeof saveMealRecipePreparation>[2];
};

function recordMealMutation<T>(
  db: Database,
  write: (transactionDb: Database) => Promise<T>,
): Promise<T> {
  return withTransactionDatabase(db, async (transactionDb) => {
    const result = await write(transactionDb);
    await recordChange(transactionDb, { kind: "source", categories: ["meal"] });
    return result;
  });
}

export function saveMealRecipePreparationWorkflow(
  context: MealMutationContext,
  input: SaveMealRecipePreparationInput,
) {
  return recordMealMutation(context.db, (db) =>
    saveMealRecipePreparation(db, input, context.actorContext),
  );
}

export function setMealIntakeIntentWorkflow(
  context: MealMutationContext,
  input: SetMealIntakeIntentInput,
) {
  return recordMealMutation(context.db, (db) =>
    input.entryKind === "food"
      ? setMealFoodIntakeIntent(db, input, context.actorContext)
      : setMealRecipePortionIntakeIntent(db, input, context.actorContext),
  );
}

export async function addRecipeToMealWorkflow(
  context: MealMutationContext,
  input: typeof mealAddRecipeInput._output,
) {
  const mealId = await mealShortcodes.one(context.db, input.mealId);
  return recordMealMutation(context.db, async (db) => {
    if (input.convertToCooked)
      await updateMeal(
        db,
        mealId,
        { mealKind: "cooked" },
        context.actorContext,
      );
    return addRecipeToMeal(
      db,
      mealId,
      {
        recipeId: input.recipeId,
        scale: input.scale,
        sortOrder: input.sortOrder,
        estimatedYieldGrams: input.estimatedYieldGrams,
        decisions: input.decisions,
      },
      context.actorContext,
    );
  });
}

export async function duplicateMealWorkflow(
  context: MealMutationContext,
  input: typeof mealDuplicateInput._output,
) {
  const mealId = await mealShortcodes.one(context.db, input.mealId);
  return recordMealMutation(context.db, (db) =>
    duplicateMeal(db, context.actorContext, mealId, input.date),
  );
}

export function copyMealRangeWorkflow(
  context: MealMutationContext,
  input: typeof mealCopyRangeInput._output,
) {
  return recordMealMutation(context.db, (db) =>
    copyMealRange(db, context.actorContext, input),
  );
}

export function updateMealRecipeWorkflow(
  context: MealMutationContext,
  { id, ...data }: typeof mealUpdateRecipeInput._output,
) {
  return recordMealMutation(context.db, (db) =>
    updateMealRecipe(db, id, data, context.actorContext),
  );
}

export function removeMealRecipeWorkflow(
  context: MealMutationContext,
  input: typeof mealRecipeIdInput._output,
) {
  return recordMealMutation(context.db, (db) =>
    removeMealRecipe(db, input.id, context.actorContext),
  );
}

type ShoppingInput = typeof shoppingListInput._output;
type MealRows = Awaited<ReturnType<typeof getMealsByDateRange>>;

const selectShoppingRequirements = (
  input: ShoppingInput,
  meals: MealRows,
  throughMealId?: MealStockOut["mealId"],
) => {
  const publicLines: PlannedLine[] = [];
  const lineMeta: (Omit<
    ShoppingListContribution,
    | "needValue"
    | "needUpperValue"
    | "lineIndex"
    | "via"
    | "linePath"
    | "amount"
    | "allocation"
    | "unallocatedReason"
  > & { currentDecisions: RecipeDecisions })[] = [];
  const ordered = inStockOrder(
    meals.filter((m) => contributesToShoppingList(m.mealKind)),
  );
  let cookedMeals = ordered;
  if (throughMealId) {
    const throughIndex = ordered.findIndex(({ id }) => id === throughMealId);
    if (throughIndex < 0) {
      throw createAppError("MEAL_NOT_FOUND", `Meal ${throughMealId} not found`);
    }
    cookedMeals = ordered.slice(0, throughIndex + 1);
  }
  const omittedMeals = meals
    .filter((m) => !contributesToShoppingList(m.mealKind))
    .map((m) => ({
      id: m.id,
      displayName: m.displayName,
      date: m.date,
      omission: {
        reason: mealKindSchema.exclude(["cooked"]).parse(m.mealKind),
        label: MEAL_KIND_LABELS[m.mealKind],
      },
    }));
  const excluded = new Set(input.excludedMealIds ?? []);
  for (const m of cookedMeals.filter((meal) => !excluded.has(meal.id)))
    for (const mr of m.recipes) {
      publicLines.push({
        recipeId: mr.recipeId,
        scale: mr.scale,
        ...(mr.decisions ? { decisions: mr.decisions } : {}),
      });
      lineMeta.push({
        mealId: m.id,
        mealName: m.displayName,
        date: m.date,
        mealRecipeId: mr.id,
        recipeId: mr.recipeId,
        recipeName: mr.recipe.name,
        scale: mr.scale,
        currentDecisions: mr.decisions ?? {},
      });
    }
  return { input, cookedMeals, omittedMeals, publicLines, lineMeta };
};

const presentShoppingRequirements = ({
  input,
  cookedMeals,
  omittedMeals,
  lineMeta,
  needs,
  unexpanded,
  decisionNodes,
}: ReturnType<typeof selectShoppingRequirements> &
  Awaited<ReturnType<AvailabilityService["getAggregatedNeeds"]>>) => {
  const items = needs
    .map(({ sources, ...n }: AggregatedNeed): ShoppingListItem => {
      const membership = shoppingMembership(n);
      return {
        ...n,
        product: n.product ?? null,
        alternateName: n.alternateName ?? null,
        needUpperValue: n.needUpperValue ?? null,
        shortfallUpper: n.shortfallUpper ?? null,
        satisfiedByOptionIndex: n.satisfiedByOptionIndex ?? null,
        stock: n.stock ?? [],
        membership,
        estimatedCost: membership === "usuallyOnHand" ? null : n.estimatedCost,
        checkoutCost: membership === "usuallyOnHand" ? null : n.checkoutCost,
        perMeal: sources.flatMap((s) => {
          const meta = lineMeta[s.lineIndex];
          if (!meta) return [];
          const { currentDecisions: _decisions, ...contributionMeta } = meta;
          return [
            {
              ...contributionMeta,
              needValue: s.needValue,
              needUpperValue: s.needUpperValue ?? null,
              amount: s.amount,
              lineIndex: s.lineIndex,
              via: s.via,
              ...(s.linePath === undefined ? {} : { linePath: s.linePath }),
              allocation: s.allocation ?? null,
              unallocatedReason: s.unallocatedReason ?? null,
            },
          ];
        }),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const costs = computeDualCost(shoppingPurchaseCostInputs(items));
  return {
    from: input.from,
    to: input.to,
    meals: cookedMeals.map((m) => ({
      id: m.id,
      displayName: m.displayName,
      date: m.date,
    })),
    omittedMeals,
    items,
    estimatedTotal: costs.usedTotal,
    checkoutTotal: costs.checkoutTotal,
    pricedItems: costs.pricedCount - costs.usedUnknownCount,
    checkoutPricedItems: costs.pricedCount - costs.checkoutUnknownCount,
    unexpanded: unexpanded.flatMap((b: BlockedSubRecipe) => {
      const meta = lineMeta[b.lineIndex];
      return meta
        ? [
            {
              recipeId: b.recipeId,
              name: b.name,
              reason: b.reason,
              amount: b.amount,
              via: b.via,
              mealId: meta.mealId,
              mealName: meta.mealName,
              date: meta.date,
              parentRecipeId: meta.recipeId,
              parentRecipeName: meta.recipeName,
              mealRecipeId: meta.mealRecipeId,
              lineIndex: b.lineIndex,
            },
          ]
        : [];
    }),
    decisionNodes: decisionNodes.flatMap((node: DecisionNode) => {
      const meta = lineMeta[node.lineIndex];
      return meta
        ? [
            {
              mealId: meta.mealId,
              mealName: meta.mealName,
              date: meta.date,
              mealRecipeId: meta.mealRecipeId,
              recipeId: meta.recipeId,
              recipeName: meta.recipeName,
              scale: meta.scale,
              linePath: node.linePath,
              lineId: node.lineId,
              via: node.via,
              name: node.name,
              optional: node.optional,
              excluded: node.excluded,
              subRecipeId: node.subRecipeId,
              subRecipeMode: node.subRecipeMode,
              activeOptionIndex: node.activeOptionIndex,
              decisionSource: node.decisionSource,
              options: node.options,
              currentDecisions: meta.currentDecisions,
            },
          ]
        : [];
    }),
  };
};

export async function getShoppingListWorkflow(
  db: Database,
  input: ShoppingInput,
  availability: Pick<AvailabilityService, "getAggregatedNeeds">,
) {
  const meals = await getMealsByDateRange(db, input.from, input.to);
  const selection = selectShoppingRequirements(input, meals);
  return presentShoppingRequirements({
    ...selection,
    ...(await availability.getAggregatedNeeds(selection.publicLines)),
  });
}

export async function getMealStockWorkflow(
  db: Database,
  { mealId }: typeof mealStockInput._output,
  availability: Pick<AvailabilityService, "getAggregatedNeeds">,
): Promise<MealStockOut> {
  const target = await requireMeal(db, await mealShortcodes.one(db, mealId));
  const date = target.date;
  const from = mealAllocationStart(date);
  if (!contributesToShoppingList(target.mealKind)) {
    return { mealId, from, date, toBuy: 0, items: [], unexpanded: [] };
  }
  const selection = selectShoppingRequirements(
    { from, to: date },
    await getMealsByDateRange(db, from, date),
    mealId,
  );
  const plan = presentShoppingRequirements({
    ...selection,
    ...(await availability.getAggregatedNeeds(selection.publicLines)),
  });
  return presentMealStock(plan, mealId);
}

async function readMeals(db: Database, rows: MealRows) {
  return readPublicEntityRows({
    db,
    entity: "meal",
    projection: "list",
    rows,
  });
}

export const mealHandlers = implementOperationDomain(mealContract, {
  photoShelfContext: (context, input) =>
    readMealPhotoShelfContext(context.db, input),
  linkRestaurant: (context, input) =>
    linkMealRestaurant(context.db, context.actorContext, input),
  getNutrition: (context, input) =>
    getMealNutrition(
      context.db,
      input,
      context.usdaClient,
      context.services.recipeCosting,
    ),
  saveFoods: (context, input) =>
    saveMealFoods(
      context.db,
      input.entries,
      context.actorContext,
      context.usdaClient,
    ),
  saveFood: (context, input) =>
    saveMealFood(context.db, input, context.actorContext, context.usdaClient),
  removeFood: (context, input) =>
    removeMealFood(context.db, input, context.actorContext),
  setIntakeIntent: setMealIntakeIntentWorkflow,
  getByDateRange: async (context, input) =>
    readMeals(
      context.db,
      await getMealsByDateRange(context.db, input.from, input.to),
    ),
  upcomingSummary: async (context, input) =>
    publicFieldEnvelopeRows({
      db: context.db,
      entity: "meal",
      schema: upcomingMealSummaryOut.element,
      rows: await getUpcomingMealSummary(context.db, input.from, input.to),
    }),
  getPreparations: (context, input) =>
    getMealPreparations(context.db, input, context.services.recipeCosting),
  getStock: (context, input) =>
    getMealStockWorkflow(context.db, input, context.services.availability),
  getShoppingList: (context, input) =>
    getShoppingListWorkflow(context.db, input, context.services.availability),
  addRecipe: async (context, input) =>
    (
      await readMeals(context.db, [
        (await addRecipeToMealWorkflow(context, input)).meal,
      ])
    )[0]!,
  duplicate: async (context, input) => {
    const copied = await duplicateMealWorkflow(context, input);
    const created = await readMealById(context.db, copied.mealIds[0]!);
    if (!created) throw new Error("Duplicated meal could not be reloaded");
    return (await readMeals(context.db, [created]))[0]!;
  },
  copyRange: async (context, input) => {
    const copied = await copyMealRangeWorkflow(context, input);
    return {
      copied: copied.mealIds.length,
      mealIds: copied.mealShortcodes,
      skippedPortions: copied.skippedPortions,
    };
  },
  updateRecipe: async (context, input) =>
    (
      await readMeals(context.db, [
        await updateMealRecipeWorkflow(context, input),
      ])
    )[0]!,
  removeRecipe: async (context, input) =>
    (
      await readMeals(context.db, [
        await removeMealRecipeWorkflow(context, input),
      ])
    )[0]!,
  savePreparation: saveMealRecipePreparationWorkflow,
  dailyIntake: async (context, input) =>
    dailyIntake(
      await getMealNutrition(
        context.db,
        { date: input.date },
        context.usdaClient,
        context.services.recipeCosting,
      ),
      input,
    ),
  intakeRange: (context, input) =>
    readIntakeRange(context.db, context.usdaClient, input, {
      recipeCosting: context.services.recipeCosting,
    }),
  previewEntryChange: (context, input) =>
    previewEntryChange(context.db, context.usdaClient, input.change),
  applyEntryChange: (context, input) =>
    applyEntryChange(
      context.db,
      context.usdaClient,
      input,
      context.actorContext,
    ),
  logMeal: async (context, input) => {
    const sources = await resolveUsdaSources(input.foods, context.usdaClient);
    return withTransaction(context.db, async (tx) => {
      const logged = await logMealTx(tx, input, context.actorContext, sources);
      await recordChange(tx, { kind: "source", categories: ["meal"] });
      return logged;
    });
  },
  preparationsDetail: async (context, input) =>
    mealPreparations(
      await getMealPreparations(
        context.db,
        { mealId: input.mealId },
        context.services.recipeCosting,
      ),
      input.nutrition,
    ),
  planRecipe: async (context, { nutrition, ...recipeInput }) =>
    addedMealRecipe(
      await addRecipeToMealWorkflow(context, recipeInput),
      nutrition,
    ),
});

/** Keep cost and the requested nutrient estimates for the preparation read. */
const trimNutrition =
  (detail: MealPreparationNutritionDetail) =>
  (totals: NutritionTotals): NutritionTotalsPartial => {
    if (detail === "full") return totals;
    if (detail === "macros")
      return {
        cost: totals.cost,
        nutrition: Object.fromEntries(
          macroKeys.map((key) => [key, totals.nutrition[key]]),
        ),
      };
    if (detail === "kcal")
      return { cost: totals.cost, nutrition: { kcal: totals.nutrition.kcal } };
    return { cost: totals.cost, nutrition: {} };
  };

/** The meal-nutrition read projected onto one eater using the summary's single `asOf`. */
export function dailyIntake(
  summary: Awaited<ReturnType<typeof getMealNutrition>>,
  params: z.output<typeof dailyIntakeInput>,
) {
  const person = summary.people.find(
    (candidate) => candidate.eater.id === params.partyId,
  );
  const today = householdLocalDate(summary.asOf);
  const hasActual =
    person?.foods.some((food) => countsAsActualIntake(food.intakeState)) ??
    false;
  const hasPlanned =
    person?.foods.some((food) => food.intakeState === "planned") ?? false;
  const status =
    hasActual && hasPlanned
      ? ("partial" as const)
      : hasActual
        ? ("logged" as const)
        : hasPlanned || params.date > today
          ? ("planned" as const)
          : ("logged" as const);
  return {
    date: params.date,
    partyId: params.partyId,
    asOf: summary.asOf,
    nextTransitionAt: person?.nextTransitionAt ?? null,
    status,
    hasEstimates: person?.hasEstimates ?? false,
    projectedHasEstimates: person?.projectedHasEstimates ?? false,
    nutrition: person ? compactTotals(person.totals, params.nutrition) : null,
    projectedNutrition: person
      ? compactTotals(person.projectedTotals, params.nutrition)
      : null,
    meals:
      person?.meals.map(
        ({
          meal,
          totals,
          projectedTotals,
          hasEstimates,
          projectedHasEstimates,
          nextTransitionAt,
        }) => ({
          mealId: meal.id,
          name: meal.displayName,
          hasEstimates,
          projectedHasEstimates,
          nextTransitionAt,
          nutrition: compactTotals(totals, params.nutrition),
          projectedNutrition: compactTotals(projectedTotals, params.nutrition),
          foods: params.includeFoods
            ? person.foods
                .filter((food) => food.meal.id === meal.id)
                .map((food) => ({
                  ...compactEntry(food, params.partyId, params.nutrition),
                  nextTransitionAt: food.nextTransitionAt,
                }))
            : undefined,
        }),
      ) ?? [],
  };
}

/** Every totals block of a preparation view trimmed to the requested detail. */
export function mealPreparations(
  view: Awaited<ReturnType<typeof getMealPreparations>>,
  nutrition: MealPreparationNutritionDetail,
) {
  const project = trimNutrition(nutrition);
  return {
    mealId: view.mealId,
    ...(view.asOf !== undefined ? { asOf: view.asOf } : {}),
    ...(view.nextTransitionAt !== undefined
      ? { nextTransitionAt: view.nextTransitionAt }
      : {}),
    preparations: view.preparations.map((preparation) => ({
      ...preparation,
      totals: project(preparation.totals),
      portions: preparation.portions.map((portion) => ({
        ...portion,
        totals: project(portion.totals),
      })),
    })),
    totals: {
      confirmed: {
        ...view.totals.confirmed,
        totals: project(view.totals.confirmed.totals),
      },
      projected: {
        ...view.totals.projected,
        totals: project(view.totals.projected.totals),
      },
    },
  };
}

/** Compact meal identity and cost/kcal coverage, plus the requested nutrients. */
export function addedMealRecipe(
  result: Awaited<ReturnType<typeof addRecipeToMealWorkflow>>,
  nutrition: z.output<typeof addRecipeNutritionDetail>,
) {
  const { meal } = result;
  return {
    id: meal.id,
    mealRecipeId: result.mealRecipeId,
    name: meal.displayName,
    coverage: {
      cost: compactValue(meal.totals.cost),
      kcal: compactValue(meal.totals.nutrition.kcal),
    },
    nutrition:
      nutrition === "none" ? undefined : compactTotals(meal.totals, nutrition),
  };
}
