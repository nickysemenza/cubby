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
  shoppingListInput,
  mealRecipeIdInput,
  mealUpdateRecipeInput,
  ShoppingListContribution,
} from "@cubby/schemas/meal";
import { upcomingMealSummaryOut } from "@cubby/schemas/meal";
import {
  contributesToShoppingList,
  mealKindSchema,
  MEAL_KIND_LABELS,
} from "@cubby/schemas/meal-classification";
import {
  nutrientKey,
  type NutritionTotals,
  type NutritionTotalsPartial,
} from "@cubby/schemas/nutrition";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { sumBy } from "es-toolkit";
import type { z } from "zod";

import {
  type addRecipeNutritionDetail,
  type dailyIntakeInput,
  type mealCopyRangeInput,
  type mealDuplicateInput,
  mealContract,
} from "~/contracts/meal.contract";
import { householdLocalDate } from "~/lib/household-date";
import { countsAsActualIntake } from "~/lib/meal-intake";
import type { Database } from "~/server/db";
import {
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { logMealTx } from "~/server/domains/diary/repo/log-meal";
import { compactEstimateValue as compactValue } from "~/server/domains/diary/service/diary.service";
import { copyMealRange, duplicateMeal } from "~/server/domains/meal/repo/copy";
import {
  addRecipeToMeal,
  getMealsByDateRange,
  getUpcomingMealSummary,
  removeMealRecipeWithEntityId,
  updateMeal,
  updateMealRecipeWithEntityId,
} from "~/server/domains/meal/repo/crud";
import { readMealById } from "~/server/domains/meal/repo/crud";
import {
  saveMealFood,
  saveMealFoods,
  removeMealFood,
  resolveUsdaSources,
  setMealFoodIntakeIntent,
} from "~/server/domains/meal/repo/food";
import {
  getMealPreparations,
  saveMealRecipePreparation,
  setMealRecipePortionIntakeIntent,
} from "~/server/domains/meal/repo/portions";
import {
  applyEntryChange,
  previewEntryChange,
} from "~/server/domains/meal/service/entry-change.service";
import {
  compactEntry,
  compactTotals,
  macroKeys,
  readIntakeRange,
} from "~/server/domains/meal/service/meal-entry-read.service";
import { getMealNutrition } from "~/server/domains/meal/service/meal-nutrition.service";
import type {
  AvailabilityService,
  PlannedLine,
} from "~/server/domains/recipe/service/availability.service";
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

export function saveMealRecipePreparationWorkflow(
  context: MealMutationContext,
  input: SaveMealRecipePreparationInput,
) {
  return withTransactionDatabase(context.db, async (transactionDb) => {
    const result = await saveMealRecipePreparation(
      transactionDb,
      input,
      context.actorContext,
    );
    await recordChange(transactionDb, {
      kind: "source",
      categories: ["meal"],
    });
    return result;
  });
}

export function setMealIntakeIntentWorkflow(
  context: MealMutationContext,
  input: SetMealIntakeIntentInput,
) {
  return withTransactionDatabase(context.db, async (transactionDb) => {
    const result =
      input.entryKind === "food"
        ? await setMealFoodIntakeIntent(
            transactionDb,
            input,
            context.actorContext,
          )
        : await setMealRecipePortionIntakeIntent(
            transactionDb,
            input,
            context.actorContext,
          );
    await recordChange(transactionDb, {
      kind: "source",
      categories: ["meal"],
    });
    return result;
  });
}

export async function addRecipeToMealWorkflow(
  context: MealMutationContext,
  input: typeof mealAddRecipeInput._output,
) {
  const mealId = await mealShortcodes.one(context.db, input.mealId);
  return withTransactionDatabase(context.db, async (transactionDb) => {
    const result = await withTransactionDatabase(transactionDb, async (db) => {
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
    await recordChange(transactionDb, {
      kind: "source",
      categories: ["meal"],
    });
    return result;
  });
}

export async function duplicateMealWorkflow(
  context: MealMutationContext,
  input: typeof mealDuplicateInput._output,
) {
  const mealId = await mealShortcodes.one(context.db, input.mealId);
  return withTransactionDatabase(context.db, async (transactionDb) => {
    const result = await duplicateMeal(
      transactionDb,
      context.actorContext,
      mealId,
      input.date,
    );
    await recordChange(transactionDb, {
      kind: "source",
      categories: ["meal"],
    });
    return result;
  });
}

export function copyMealRangeWorkflow(
  context: MealMutationContext,
  input: typeof mealCopyRangeInput._output,
) {
  return withTransactionDatabase(context.db, async (transactionDb) => {
    const result = await copyMealRange(
      transactionDb,
      context.actorContext,
      input,
    );
    await recordChange(transactionDb, {
      kind: "source",
      categories: ["meal"],
    });
    return result;
  });
}

export async function updateMealRecipeWorkflow(
  context: MealMutationContext,
  input: typeof mealUpdateRecipeInput._output,
) {
  const updated = await updateMealRecipeWithEntityId(
    context.db,
    input.id,
    {
      scale: input.scale,
      sortOrder: input.sortOrder,
      decisions: input.decisions,
      cookNote: input.cookNote,
    },
    context.actorContext,
  );
  return updated.output;
}

export async function removeMealRecipeWorkflow(
  context: MealMutationContext,
  input: typeof mealRecipeIdInput._output,
) {
  const removed = await withTransactionDatabase(
    context.db,
    async (transactionDb) => {
      const result = await removeMealRecipeWithEntityId(
        transactionDb,
        input.id,
        context.actorContext,
      );
      await recordChange(transactionDb, {
        kind: "source",
        categories: ["meal"],
      });
      return result;
    },
  );
  return removed.output;
}

type ShoppingInput = typeof shoppingListInput._output;
type ShoppingMeals = Awaited<ReturnType<typeof getMealsByDateRange>>;

const selectShoppingRequirements = (
  input: ShoppingInput,
  meals: ShoppingMeals,
) => {
  const publicLines: PlannedLine[] = [];
  const lineMeta: (Omit<
    ShoppingListContribution,
    "needValue" | "lineIndex" | "via" | "amount"
  > & { currentDecisions: RecipeDecisions })[] = [];
  const cookedMeals = meals.filter((m) =>
    contributesToShoppingList(m.mealKind),
  );
  const omittedMeals = meals
    .filter((m) => !contributesToShoppingList(m.mealKind))
    .map((m) => ({
      id: m.id,
      name: m.name,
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
        mealName: m.name,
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
    .map((n: AggregatedNeed) => ({
      key: n.key,
      product: n.product ?? null,
      alternateName: n.alternateName ?? null,
      ingredientId: n.ingredientId,
      name: n.name,
      categoryName: n.categoryName,
      basisUnit: n.basisUnit,
      needValue: n.needValue,
      needUpperValue: n.needUpperValue ?? null,
      haveValue: n.haveValue,
      shortfall: n.shortfall,
      shortfallUpper: n.shortfallUpper ?? null,
      status: n.status,
      usuallyOnHand: n.usuallyOnHand,
      covered: n.covered,
      availabilitySource: n.availabilitySource,
      quantityIssues: n.quantityIssues,
      satisfiedByOptionIndex: n.satisfiedByOptionIndex ?? null,
      membership: n.usuallyOnHand
        ? ("usuallyOnHand" as const)
        : n.covered && n.quantityIssues.length === 0 && n.shortfallUpper == null
          ? ("covered" as const)
          : ("buy" as const),
      estimatedCost: n.usuallyOnHand ? null : n.estimatedCost,
      checkoutCost: n.usuallyOnHand ? null : n.checkoutCost,
      presentation: n.presentation,
      perMeal: n.sources.flatMap((s) => {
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
          },
        ];
      }),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  // A purchase the low end of a range doesn't call for stays out of the totals.
  const required = items.filter(
    (i) =>
      i.membership === "buy" &&
      !(i.status === "ok" && i.shortfallUpper != null),
  );
  return {
    from: input.from,
    to: input.to,
    meals: cookedMeals.map((m) => ({ id: m.id, name: m.name, date: m.date })),
    omittedMeals,
    items,
    estimatedTotal: sumBy(required, (i) => i.estimatedCost ?? 0),
    checkoutTotal: sumBy(required, (i) => i.checkoutCost ?? 0),
    pricedItems: required.filter((i) => i.estimatedCost != null).length,
    checkoutPricedItems: required.filter((i) => i.checkoutCost != null).length,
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

async function readMeals(
  db: Database,
  rows: Awaited<ReturnType<typeof getMealsByDateRange>>,
) {
  return readPublicEntityRows({
    db,
    entity: "meal",
    projection: "list",
    rows,
  });
}

export const mealHandlers = implementOperationDomain(mealContract, {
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
  setIntakeIntent: (context, input) =>
    setMealIntakeIntentWorkflow(context, input),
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
  savePreparation: (context, input) =>
    saveMealRecipePreparationWorkflow(context, input),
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
        : hasPlanned
          ? ("planned" as const)
          : params.date > today
            ? ("planned" as const)
            : ("logged" as const);
  return {
    date: params.date,
    partyId: params.partyId,
    asOf: summary.asOf,
    nextTransitionAt: person?.nextTransitionAt ?? summary.nextTransitionAt,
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
          name: meal.name,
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
  const keys =
    nutrition === "full"
      ? nutrientKey.options
      : nutrition === "macros"
        ? macroKeys
        : nutrition === "kcal"
          ? (["kcal"] as const)
          : [];
  return {
    id: meal.id,
    mealRecipeId: result.mealRecipeId,
    name: meal.name ?? meal.mealType ?? meal.date,
    coverage: {
      cost: compactValue(meal.totals.cost),
      kcal: compactValue(meal.totals.nutrition.kcal),
    },
    nutrition:
      keys.length > 0
        ? Object.fromEntries(
            keys.map((key) => [key, compactValue(meal.totals.nutrition[key])]),
          )
        : undefined,
  };
}
