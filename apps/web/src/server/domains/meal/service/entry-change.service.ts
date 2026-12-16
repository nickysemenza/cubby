import { optionalAmountFromColumns } from "@cubby/schemas/codec";
import type { ActorContext } from "@cubby/schemas/context";
import {
  type IngredientId,
  type MealFoodEntryId,
  type MealId,
  type MealRecipeId,
  type MealRecipePortionId,
  type MealShortcode,
  type ProductId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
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
import { and, eq, inArray } from "drizzle-orm";
import type { z } from "zod";

import {
  countsAsActualIntake,
  countsAsProjectedIntake,
  createIntakeClock,
  type IntakeClock,
} from "~/lib/meal-intake";
import { aggregateTotals } from "~/lib/nutrition-estimates";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { optionalAmountToColumns } from "~/server/db/helpers/transform";
import {
  ingredient,
  ledgerParty,
  meal,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  product,
} from "~/server/db/schema";
import {
  evidenceAfterSourceChange,
  publicEvidence,
} from "~/server/domains/meal/repo/evidence";
import {
  getMealNutritionRows,
  lockIngredientsForReference,
  lockProductsForReference,
} from "~/server/domains/meal/repo/food";
import type { UsdaFoodBatchPort } from "~/server/domains/usda-food/repo/usda-helpers";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  canonicalJson,
  jsonSnapshot,
  sha256CanonicalJson,
} from "~/server/lib/canonical-json";

import { compactTotals, entryRefOf } from "./meal-entry-read.service";
import {
  assembleMealNutrition,
  hydrateMealNutritionRows,
  type MealNutritionRows,
  nutritionRowsByDate,
} from "./meal-nutrition.service";

type FoodRow = MealNutritionRows["foods"][number];
type Hydrated = Awaited<ReturnType<typeof hydrateMealNutritionRows>>;
type EntryRef = EntryChangeOut["rows"][number]["entry"];
type RelinkChange = Extract<MealEntryChange, { kind: "relink" }>;

const unavailable = () =>
  createAppError(
    "RECORD_WORK_STALE",
    "An entry in this change is no longer available. Refresh the day and preview again.",
  );

/** Where each selected row is stored, and the meals its change touches. */
type SelectedRow = {
  ref: EntryRef;
  key: string;
  date: string;
  mealId: MealId;
  mealCode: MealShortcode;
  eaterId: string;
} & (
  | { foodId: MealFoodEntryId }
  | {
      portionId: MealRecipePortionId;
      mealRecipeId: MealRecipeId;
      sourceMealId: MealId;
      sourceMealCode: MealShortcode;
    }
);

/** Selected handles; a relink names entries by id alone, wherever they are. */
const handlesOf = (change: MealEntryChange) =>
  change.kind === "relink"
    ? change.entries.map(({ id }) => ({
        entryKind: "food" as const,
        id,
        mealId: undefined,
      }))
    : [change.keep, ...change.remove];

async function loadSelection(
  db: Database,
  change: MealEntryChange,
): Promise<SelectedRow[]> {
  const refs = handlesOf(change);
  const foodIds = refs.flatMap((ref) =>
    ref.entryKind === "food" ? [ref.id] : [],
  );
  const batchIds = refs.flatMap((ref) =>
    ref.entryKind === "recipePortion" ? [ref.mealRecipeId] : [],
  );
  const foods = foodIds.length
    ? await getDb(db)
        .select({
          id: mealFoodEntry.id,
          mealId: meal.id,
          mealCode: meal.shortcode,
          date: meal.date,
          eaterId: ledgerParty.shortcode,
        })
        .from(mealFoodEntry)
        .innerJoin(
          meal,
          and(eq(mealFoodEntry.mealId, meal.id), notDeleted(meal)),
        )
        .innerJoin(
          ledgerParty,
          and(
            eq(mealFoodEntry.ledgerPartyId, ledgerParty.id),
            notDeleted(ledgerParty),
          ),
        )
        .where(
          and(inArray(mealFoodEntry.id, foodIds), notDeleted(mealFoodEntry)),
        )
    : [];
  const portions = batchIds.length
    ? await getDb(db)
        .select({
          id: mealRecipePortion.id,
          mealRecipeId: mealRecipe.id,
          sourceMealId: mealRecipe.mealId,
          mealId: meal.id,
          mealCode: meal.shortcode,
          date: meal.date,
          eaterId: ledgerParty.shortcode,
        })
        .from(mealRecipePortion)
        .innerJoin(
          mealRecipe,
          and(
            eq(mealRecipePortion.mealRecipeId, mealRecipe.id),
            notDeleted(mealRecipe),
          ),
        )
        .innerJoin(
          meal,
          and(eq(mealRecipePortion.mealId, meal.id), notDeleted(meal)),
        )
        .innerJoin(
          ledgerParty,
          and(
            eq(mealRecipePortion.ledgerPartyId, ledgerParty.id),
            notDeleted(ledgerParty),
          ),
        )
        .where(
          and(
            inArray(mealRecipePortion.mealRecipeId, batchIds),
            notDeleted(mealRecipePortion),
          ),
        )
    : [];
  const sourceMeals = portions.length
    ? await getDb(db)
        .select({ id: meal.id, shortcode: meal.shortcode })
        .from(meal)
        .where(
          and(
            inArray(
              meal.id,
              portions.map((row) => row.sourceMealId),
            ),
            notDeleted(meal),
          ),
        )
    : [];
  const sourceMealCode = new Map(
    sourceMeals.map((row) => [row.id, row.shortcode]),
  );
  const byKey = new Map<string, SelectedRow>();
  for (const { id, mealCode, ...row } of foods) {
    const ref: EntryRef = {
      entryKind: "food",
      mealId: parseShortcodeFor("meal", mealCode),
      id,
    };
    byKey.set(diaryEntryRefKey(ref), {
      ...row,
      ref,
      key: diaryEntryRefKey(ref),
      mealCode: ref.mealId,
      foodId: id,
    });
  }
  for (const { id, mealCode, ...row } of portions) {
    const sourceCode = sourceMealCode.get(row.sourceMealId);
    if (!sourceCode) continue;
    const ref: EntryRef = {
      entryKind: "recipePortion",
      mealRecipeId: row.mealRecipeId,
      mealId: parseShortcodeFor("meal", mealCode),
      ledgerPartyId: parseShortcodeFor("ledgerParty", row.eaterId),
    };
    byKey.set(diaryEntryRefKey(ref), {
      ...row,
      ref,
      key: diaryEntryRefKey(ref),
      mealCode: ref.mealId,
      portionId: id,
      sourceMealCode: parseShortcodeFor("meal", sourceCode),
    });
  }
  const selected = refs.map((ref) => {
    const row = byKey.get(diaryEntryRefKey(ref));
    return ref.mealId === undefined || ref.mealId === row?.mealCode
      ? row
      : undefined;
  });
  if (!selected.every((row) => row !== undefined)) throw unavailable();
  if (
    change.kind === "resolveDuplicates" &&
    selected.some(
      (row) =>
        row.eaterId !== selected[0]!.eaterId || row.date !== selected[0]!.date,
    )
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Duplicates must be the same eater's entries on the same day.",
    );
  return selected;
}

type RelinkTarget =
  | { kind: "product"; id: ProductId; code: string; name: string }
  | { kind: "ingredient"; id: IngredientId; code: string; name: string };

async function loadTarget(
  db: Database,
  target: RelinkChange["target"],
): Promise<RelinkTarget> {
  if (target.kind === "product") {
    const id = await resolveOrThrow(db, "product", target.productId);
    const [row] = await getDb(db)
      .select({ name: product.name })
      .from(product)
      .where(and(eq(product.id, id), notDeleted(product)));
    if (!row) throw createAppError("PRODUCT_NOT_FOUND", "Product not found");
    return { kind: "product", id, code: target.productId, name: row.name };
  }
  const id = await resolveOrThrow(db, "ingredient", target.ingredientId);
  const [row] = await getDb(db)
    .select({ name: ingredient.name })
    .from(ingredient)
    .where(and(eq(ingredient.id, id), notDeleted(ingredient)));
  if (!row)
    throw createAppError("INGREDIENT_NOT_FOUND", "Ingredient not found");
  return { kind: "ingredient", id, code: target.ingredientId, name: row.name };
}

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
      impact: [...impact].sort((a,b) =>
        (a.eater.id + a.date).localeCompare(b.eater.id+b.date),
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
      canApply: outRows.every((row) =>
        row.blocked === null && !row.warnings.includes("amount_not_convertible"),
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

/**
 * Hold everything the recompute reads that another diary write could move, in
 * the order every diary write locks: meals, catalog target, batches, rows.
 * Meals are shared rather than referenced so their day cannot change. A
 * catalog edit that commits later needs no lock: linked history follows it.
 */
async function lockPlan(tx: DrizzleTransaction, plan: EntryChangePlan) {
  const mealIds = new Set(
    plan.selected.flatMap((row) =>
      "portionId" in row ? [row.mealId, row.sourceMealId] : [row.mealId],
    ),
  );
  await tx
    .select({ id: meal.id })
    .from(meal)
    .where(and(inArray(meal.id, [...mealIds]), notDeleted(meal)))
    .orderBy(meal.id)
    .for("share");
  if (plan.target?.kind === "product")
    await lockProductsForReference(tx, [plan.target.id]);
  if (plan.target?.kind === "ingredient")
    await lockIngredientsForReference(tx, [plan.target.id]);
  const portions = plan.selected.flatMap((row) =>
    "portionId" in row ? [row] : [],
  );
  const foodIds = plan.selected.flatMap((row) =>
    "foodId" in row ? [row.foodId] : [],
  );
  if (portions.length > 0)
    await tx
      .select({ id: mealRecipe.id })
      .from(mealRecipe)
      .where(
        and(
          inArray(
            mealRecipe.id,
            portions.map((row) => row.mealRecipeId),
          ),
          notDeleted(mealRecipe),
        ),
      )
      .orderBy(mealRecipe.id)
      .for("update");
  if (foodIds.length > 0)
    await tx
      .select({ id: mealFoodEntry.id })
      .from(mealFoodEntry)
      .where(and(inArray(mealFoodEntry.id, foodIds), notDeleted(mealFoodEntry)))
      .orderBy(mealFoodEntry.id)
      .for("update");
  if (portions.length > 0)
    await tx
      .select({ id: mealRecipePortion.id })
      .from(mealRecipePortion)
      .where(
        and(
          inArray(
            mealRecipePortion.id,
            portions.map((row) => row.portionId),
          ),
          notDeleted(mealRecipePortion),
        ),
      )
      .orderBy(mealRecipePortion.id)
      .for("update");
}

async function writePlan(tx: DrizzleTransaction, plan: EntryChangePlan) {
  for (const { id, values } of plan.relinks)
    await tx.update(mealFoodEntry).set(values).where(eq(mealFoodEntry.id, id));
  const deletedAt = new Date();
  const foodIds = plan.removed.flatMap((row) =>
    "foodId" in row ? [row.foodId] : [],
  );
  if (foodIds.length > 0)
    await tx
      .update(mealFoodEntry)
      .set({ deletedAt })
      .where(inArray(mealFoodEntry.id, foodIds));
  const portionIds = plan.removed.flatMap((row) =>
    "portionId" in row ? [row.portionId] : [],
  );
  if (portionIds.length > 0)
    await tx
      .update(mealRecipePortion)
      .set({ deletedAt })
      .where(inArray(mealRecipePortion.id, portionIds));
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
  return withTransaction(db, async (tx) => {
    await lockPlan(tx, reviewed);
    const plan = await planEntryChange(
      databaseForTransaction(tx),
      foods,
      change,
      clock,
    );
    assertReviewed(plan, expectedFingerprint);
    await writePlan(tx, plan);
    const written = change.kind === "relink" ? plan.selected : plan.removed;
    const affected = new Map<MealId, MealShortcode>(
      written.flatMap((row): [MealId, MealShortcode][] => [
        [row.mealId, row.mealCode],
        ...("portionId" in row
          ? [[row.sourceMealId, row.sourceMealCode] as [MealId, MealShortcode]]
          : []),
      ]),
    );
    await logAuditEntries(
      tx,
      actor,
      [...affected.keys()].sort().map((entityId) => ({
        entityKind: "meal" as const,
        entityId,
        action: "update" as const,
      })),
    );
    await recordChange(tx, { kind: "source", categories: ["meal"] });
    const { canApply: _canApply, ...out } = plan.out;
    return { ...out, affectedMealIds: [...affected.values()] };
  });
}
