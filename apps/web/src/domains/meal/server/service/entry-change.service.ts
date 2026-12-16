import {
  optionalAmountFromColumns,
  optionalAmountToColumns,
} from "@cubby/schemas/codec";
import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { MealNutritionFood, MealNutritionOut } from "@cubby/schemas/meal";
import {
  type ApplyEntryChangeOut,
  applyEntryChangeInput,
  diaryEntryRefKey,
  type EntryChangeOut,
  foodEntryKey,
  type MealEntryChange,
} from "@cubby/schemas/meal-entry-change";
import { hasKnownEstimate, nutrientKey } from "@cubby/schemas/nutrition";
import type { z } from "zod";

import {
  evidenceAfterSourceChange,
  publicEvidence,
} from "~/domains/meal/server/repo/evidence";
import { getMealNutritionRows } from "~/domains/meal/server/repo/food";
import type { UsdaFoodBatchPort } from "~/domains/usda-food/server/repo/usda-helpers";
import {
  countsAsActualIntake,
  countsAsProjectedIntake,
  createIntakeClock,
  type IntakeClock,
} from "~/lib/meal-intake";
import { aggregateTotals } from "~/lib/nutrition-estimates";
import type { Database } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";
import {
  canonicalJson,
  jsonSnapshot,
  sha256CanonicalJson,
} from "~/server/lib/canonical-json";

import {
  commitEntryChange,
  loadSelection,
  loadTarget,
  unavailable,
  type SelectedRow,
  type RelinkTarget,
} from "../repo/entry-change";
import { compactTotals, entryRefOf } from "./meal-entry-read.service";
import {
  assembleMealNutrition,
  hydrateMealNutritionRows,
  type MealNutritionRows,
  nutritionRowsByDate,
} from "./meal-nutrition.service";

type FoodRow = MealNutritionRows["foods"][number];
type Hydrated = Awaited<ReturnType<typeof hydrateMealNutritionRows>>;
type RelinkChange = Extract<MealEntryChange, { kind: "relink" }>;
/** One food row as it would read once linked to the target. */
function relinkedRow(
  row: FoodRow,
  target: RelinkTarget,
  reviewedAmount: RelinkChange["entries"][number]["amount"],
) {
  const amount = reviewedAmount ?? optionalAmountFromColumns(row.entry);
  const values = {
    sourceKind: target.kind,
    productId: target.kind === "product" ? target.id : null,
    ingredientId: target.kind === "ingredient" ? target.id : null,
    ...optionalAmountToColumns(amount),
    name: null,
    nutrients: null,
    evidence: evidenceAfterSourceChange(row.entry, amount),
  };
  const isProduct = target.kind === "product";
  const next: FoodRow = {
    ...row,
    entry: { ...row.entry, ...values },
    productId: isProduct ? target.code : null,
    productName: isProduct ? target.name : null,
    productDeletedAt: null,
    ingredientId: isProduct ? null : target.code,
    ingredientName: isProduct ? null : target.name,
    ingredientDeletedAt: null,
  };
  const linkedId =
    target.kind === "product" ? row.entry.productId : row.entry.ingredientId;
  return {
    id: row.entry.id,
    values,
    next,
    blocked:
      linkedId === target.id
        ? ("already_linked" as const)
        : amount
          ? null
          : ("amount_missing" as const),
  };
}

type SourceProduct = NonNullable<ReturnType<Hydrated["productById"]["get"]>>;

/** What a product contributes to amount math; price never moves a fingerprint. */
const productInputs = (
  row: Pick<
    SourceProduct,
    "id" | "unitMappings" | "labelNutrition" | "primaryGtin" | "fdc_id" | "food"
  >,
) => ({
  id: row.id,
  // Loaders promise no mapping order.
  unitMappings: row.unitMappings
    .map((mapping) => canonicalJson(jsonSnapshot.parse(mapping)))
    .sort(),
  labelNutrition: row.labelNutrition,
  primaryGtin: row.primaryGtin,
  fdcId: row.fdc_id,
  food: row.food,
});

function targetInputs(target: RelinkTarget, hydrated: Hydrated) {
  if (target.kind === "product") {
    const source = hydrated.productById.get(
      parseShortcodeFor("product", target.code),
    );
    return { name: target.name, product: source && productInputs(source) };
  }
  const ingredientInputs = (code: string | null | undefined) => {
    const source = code
      ? hydrated.ingredientById.get(parseShortcodeFor("ingredient", code))
      : undefined;
    return (
      source && {
        id: source.id,
        naKinds: source.naKinds,
        derivedFrom: source.derivedFromIngredientId,
        yieldFactor: source.yieldFactor,
        nutritionMode: source.nutritionMode,
        products: source.product
          .map(productInputs)
          .sort((a, b) => (a.id < b.id ? -1 : 1)),
      }
    );
  };
  const source = ingredientInputs(target.code);
  return {
    name: target.name,
    ingredient: source,
    parent: ingredientInputs(source?.derivedFrom),
  };
}

const foodsByKey = (days: Iterable<MealNutritionOut>) =>
  new Map(
    [...days].flatMap((day) =>
      day.people.flatMap((person) =>
        person.foods.map(
          (food) =>
            [
              diaryEntryRefKey(entryRefOf(food, person.eater.id)),
              { food, eater: person.eater },
            ] as const,
        ),
      ),
    ),
  );

const entryValue = (food: MealNutritionFood) => ({
  name: food.name,
  sourceKind: food.sourceKind,
  amount: food.amount,
  grams: food.grams,
  nutrition: compactTotals(food.totals, "macros"),
});

const countedTotals = (
  day: MealNutritionOut | undefined,
  eaterId: string,
  counts: typeof countsAsActualIntake,
) => {
  const foods =
    day?.people
      .find((person) => person.eater.id === eaterId)
      ?.foods.filter((food) => counts(food.intakeState)) ?? [];
  return foods.length > 0
    ? compactTotals(aggregateTotals(foods.map((food) => food.totals)), "macros")
    : null;
};

/** Row state a review depends on; later-computed caches are left out. */
const selectedState = (rows: MealNutritionRows, selected: SelectedRow) => {
  const stored =
    "foodId" in selected
      ? rows.foods.find((row) => row.entry.id === selected.foodId)?.entry
      : rows.portions
          .filter(
            (row) =>
              row.mealRecipeId === selected.mealRecipeId &&
              row.mealId === selected.mealId &&
              row.eaterId === selected.eaterId,
          )
          .map((row) => ({
            id: selected.portionId,
            recipeId: row.recipeId,
            amount: row.amount,
            intakeIntent: row.intakeIntent,
            confirmedAt: row.confirmedAt,
          }))[0];
  if (!stored) throw unavailable();
  const target = rows.meals.find((row) => row.id === selected.mealId);
  return {
    key: selected.key,
    mealId: selected.mealId,
    date: selected.date,
    mealType: target?.mealType ?? null,
    stored,
  };
};

/** Compute a change without writing it, from whatever `db` currently shows. */
async function planEntryChange(
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  change: MealEntryChange,
  clock: IntakeClock,
) {
  const selected = await loadSelection(db, change);
  const target =
    change.kind === "relink" ? await loadTarget(db, change.target) : null;
  const rows = await getMealNutritionRows(db, {
    dates: [...new Set(selected.map((row) => row.date))],
  });

  const states = selected.map((row) => selectedState(rows, row));
  const amounts = new Map(
    change.kind === "relink"
      ? change.entries.map((entry) => [entry.id, entry.amount])
      : [],
  );
  const relinks = new Map(
    target
      ? rows.foods.flatMap((row) =>
          amounts.has(row.entry.id)
            ? [
                [
                  row.entry.id,
                  relinkedRow(row, target, amounts.get(row.entry.id)),
                ] as const,
              ]
            : [],
        )
      : [],
  );
  const removed =
    change.kind === "resolveDuplicates"
      ? selected.filter((_, index) => index > 0)
      : [];
  const removedKeys = new Set(removed.map((row) => row.key));
  const nextRows: MealNutritionRows = {
    meals: rows.meals,
    foods: rows.foods.flatMap((row) =>
      removedKeys.has(foodEntryKey(row.entry.id))
        ? []
        : [relinks.get(row.entry.id)?.next ?? row],
    ),
    portions: rows.portions.filter(
      (row) =>
        !removed.some(
          (gone) =>
            "portionId" in gone &&
            gone.mealRecipeId === row.mealRecipeId &&
            gone.mealId === row.mealId &&
            gone.eaterId === row.eaterId,
        ),
    ),
  };

  // One load covers both sides, so before and after share every catalog value.
  const hydrated = await hydrateMealNutritionRows(
    db,
    {
      ...rows,
      foods: [...rows.foods, ...[...relinks.values()].map((row) => row.next)],
    },
    usdaClient,
  );
  const assembled = (source: MealNutritionRows) =>
    new Map(
      [...nutritionRowsByDate(source)].map(([date, day]) => [
        date,
        assembleMealNutrition(day, hydrated, clock),
      ]),
    );
  const beforeDays = assembled(rows);
  const afterDays = assembled(nextRows);
  const beforeFoods = foodsByKey(beforeDays.values());
  const afterFoods = foodsByKey(afterDays.values());

  const outRows = selected.map((row): EntryChangeOut["rows"][number] => {
    const before = beforeFoods.get(row.key);
    if (!before) throw unavailable();
    const after = afterFoods.get(row.key)?.food ?? null;
    const relink = "foodId" in row ? relinks.get(row.foodId) : undefined;
    const unknownAfter =
      relink && after
        ? nutrientKey.options.filter(
            (key) => !hasKnownEstimate(after.totals.nutrition[key]),
          )
        : [];
    const warnings: EntryChangeOut["rows"][number]["warnings"] = [];
    if (unknownAfter.includes("kcal")) {
      if (after?.amount && !hasKnownEstimate(after.weight))
        warnings.push("amount_not_convertible");
      warnings.push("nutrition_unknown");
    }
    return {
      entry: row.ref,
      date: row.date,
      eater: before.eater,
      action: relink ? "relink" : removedKeys.has(row.key) ? "remove" : "keep",
      before: entryValue(before.food),
      after: after && entryValue(after),
      evidence: relink
        ? publicEvidence(relink.values.evidence)
        : before.food.sourceKind === "recipe"
          ? null
          : (before.food.evidence ?? null),
      blocked: relink?.blocked ?? null,
      warnings,
      becomesUnknown: unknownAfter.filter((key) =>
        hasKnownEstimate(before.food.totals.nutrition[key]),
      ),
    };
  });

  const measured = (food: MealNutritionFood | undefined) =>
    food
      ? {
          name: food.name,
          sourceKind: food.sourceKind,
          sourceId:
            food.sourceKind === "product"
              ? food.productId
              : food.sourceKind === "ingredient"
                ? food.ingredientId
                : food.sourceKind === "recipe"
                  ? food.recipeId
                  : null,
          amount: food.amount,
          weight: food.weight,
          nutrition: food.totals.nutrition,
        }
      : null;
  const impact = [
    ...new Map(
      outRows.map((row) => [`${row.eater.id}:${row.date}`, row]),
    ).values(),
  ].map(({ eater, date }) => ({
    eater,
    date,
    actual: {
      before: countedTotals(
        beforeDays.get(date),
        eater.id,
        countsAsActualIntake,
      ),
      after: countedTotals(afterDays.get(date), eater.id, countsAsActualIntake),
    },
    projected: {
      before: countedTotals(
        beforeDays.get(date),
        eater.id,
        countsAsProjectedIntake,
      ),
      after: countedTotals(
        afterDays.get(date),
        eater.id,
        countsAsProjectedIntake,
      ),
    },
  }));

  const fingerprint = await sha256CanonicalJson(
    jsonSnapshot.parse({
      version: 2,
      impact: [...impact].sort((a, b) =>
        (a.eater.id + a.date).localeCompare(b.eater.id + b.date),
      ),
      kind: change.kind,
      keep: change.kind === "resolveDuplicates" ? selected[0]!.key : null,
      target: target && {
        kind: target.kind,
        id: target.id,
        ...targetInputs(target, hydrated),
      },
      // Sorted, so the order entries were picked in is not part of the review.
      rows: states
        .map((state) => ({
          ...state,
          before: measured(beforeFoods.get(state.key)?.food),
          after: measured(afterFoods.get(state.key)?.food),
        }))
        .sort((a, b) => (a.key < b.key ? -1 : 1)),
    }),
  );

  return {
    out: {
      kind: change.kind,
      fingerprint,
      asOf: clock.asOf,
      canApply: outRows.every(
        (row) =>
          row.blocked === null &&
          !row.warnings.includes("amount_not_convertible"),
      ),
      rows: outRows,
      impact,
    } satisfies EntryChangeOut,
    selected,
    target,
    relinks: [...relinks.values()],
    removed,
  };
}
type EntryChangePlan = Awaited<ReturnType<typeof planEntryChange>>;

export const previewEntryChange = async (
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  change: MealEntryChange,
  asOf?: Date,
): Promise<EntryChangeOut> =>
  (await planEntryChange(db, usdaClient, change, createIntakeClock(asOf))).out;

/** Answers repeated lookups from memory, so a locked recompute stays local. */
const rememberFoods = (client: UsdaFoodBatchPort): UsdaFoodBatchPort => {
  const seen = new Map<
    string,
    Awaited<ReturnType<UsdaFoodBatchPort["findFoodsBatch"]>>[number]
  >();
  return {
    findFoodsBatch: async (lookups) => {
      const keys = lookups.map((lookup) => JSON.stringify(lookup));
      const missing = lookups.filter((_, index) => !seen.has(keys[index]!));
      if (missing.length > 0) {
        const found = await client.findFoodsBatch(missing);
        missing.forEach((lookup, index) =>
          seen.set(JSON.stringify(lookup), found[index] ?? null),
        );
      }
      return keys.map((key) => seen.get(key) ?? null);
    },
  };
};

function assertReviewed(plan: EntryChangePlan, expectedFingerprint: string) {
  if (plan.out.fingerprint !== expectedFingerprint)
    throw createAppError(
      "RECORD_WORK_STALE",
      "These entries or their target changed since the preview. Preview again before applying.",
    );
  if (!plan.out.canApply)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Some entries in this change are blocked. Fix or remove them, then preview again.",
    );
}

/** Write a reviewed change, or nothing when it no longer matches its preview. */
export async function applyEntryChange(
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  { change, expectedFingerprint }: z.output<typeof applyEntryChangeInput>,
  actor: ActorContext,
  asOf?: Date,
): Promise<ApplyEntryChangeOut> {
  const clock = createIntakeClock(asOf);
  const foods = rememberFoods(usdaClient);
  // Refuse a stale review, and fetch its USDA foods, before taking any lock.
  const reviewed = await planEntryChange(db, foods, change, clock);
  assertReviewed(reviewed, expectedFingerprint);
  const receipt = await commitEntryChange(
    db,
    actor,
    reviewed,
    change,
    async (locked) => {
      const plan = await planEntryChange(locked, foods, change, clock);
      assertReviewed(plan, expectedFingerprint);
      return plan;
    },
  );
  const { canApply: _canApply, ...out } = reviewed.out;
  return { ...out, ...receipt };
}
