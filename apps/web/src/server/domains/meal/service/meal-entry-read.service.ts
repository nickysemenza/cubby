import type { DiaryEntryRef } from "@cubby/schemas/diary";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type LedgerPartyId,
  type LedgerPartyShortcode,
  mealFoodEntryId,
  mealRecipeId,
} from "@cubby/schemas/identifiers";
import type { MealNutritionFood } from "@cubby/schemas/meal";
import {
  diaryEntryRefKey,
  type IntakeRangeInput,
  type IntakeRangeOut,
  MAX_INTAKE_RANGE_DAYS,
} from "@cubby/schemas/meal-entry-change";
import { nutrientKey, type NutritionTotals } from "@cubby/schemas/nutrition";
import { and, asc, eq, gte, inArray, lte, type SQL, sql } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";

import { shiftPlainDate } from "~/lib/household-date";
import { createIntakeClock } from "~/lib/meal-intake";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  meal,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  recipe,
} from "~/server/db/schema";
import { compactEstimateValue } from "~/server/domains/diary/service/diary.service";
import { getMealNutritionRows } from "~/server/domains/meal/repo/food";
import type { RecipeCostingService } from "~/server/domains/recipe/repo/recipe-costing";
import type { UsdaFoodBatchPort } from "~/server/domains/usda-food/repo/usda-helpers";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";
import { jsonCursor } from "~/server/lib/json-cursor";

import {
  assembleMealNutrition,
  hydrateMealNutritionRows,
  nutritionRowsByDate,
} from "./meal-nutrition.service";

export const macroKeys = ["kcal", "protein", "carbs", "fat", "fiber"] as const;
const totalsKeys = {
  kcal: ["kcal"],
  macros: macroKeys,
  full: nutrientKey.options,
} as const;

/** Compact nutrients at one detail: null unknown, a number when exact. */
export const compactTotals = (
  totals: NutritionTotals,
  detail: keyof typeof totalsKeys,
) =>
  Object.fromEntries(
    totalsKeys[detail].map((key) => [
      key,
      compactEstimateValue(totals.nutrition[key]),
    ]),
  );

/** The stable handle of one assembled food. */
export const entryRefOf = (
  food: MealNutritionFood,
  ledgerPartyId: LedgerPartyShortcode,
): DiaryEntryRef =>
  food.sourceKind === "recipe"
    ? {
        entryKind: "recipePortion",
        mealRecipeId: food.mealRecipeId,
        mealId: food.meal.id,
        ledgerPartyId,
      }
    : { entryKind: "food", mealId: food.meal.id, id: food.id };

/** One assembled food as the compact MCP row every entry read shares. */
export const compactEntry = (
  food: MealNutritionFood,
  ledgerPartyId: LedgerPartyShortcode,
  detail: keyof typeof totalsKeys,
) => ({
  entry: entryRefOf(food, ledgerPartyId),
  name: food.name,
  sourceKind: food.sourceKind,
  productId: food.sourceKind === "product" ? food.productId : null,
  ingredientId: food.sourceKind === "ingredient" ? food.ingredientId : null,
  recipeId: food.sourceKind === "recipe" ? food.recipeId : null,
  sourceMealId: food.sourceKind === "recipe" ? food.sourceMealId : null,
  amount: food.amount,
  grams: food.grams,
  isEstimate: food.isEstimate,
  intakeState: food.intakeState,
  intakeIntent: food.intakeIntent,
  intakeSource: food.intakeSource,
  nutritionProvenance: food.nutritionProvenance ?? null,
  evidence: food.sourceKind === "recipe" ? null : (food.evidence ?? null),
  nutrition: compactTotals(food.totals, detail),
});

// ---------------------------------------------------------------------------
// Range read
// ---------------------------------------------------------------------------

const KIND_RANK = { food: 0, recipePortion: 1 } as const;

const rangeCursor = jsonCursor(
  z.object({
    /** Digest of the inputs this walk started with. */
    inputs: z.string(),
    asOf: z.coerce.date<string | Date>(),
    after: z.tuple([z.iso.date(), z.uuid(), z.int().min(0).max(1), z.uuid()]),
  }),
  { prefix: "intake.", invalid: "Invalid intake cursor" },
);
type RangeKey = [date: string, mealId: string, kind: number, childId: string];

const compareKeys = (a: RangeKey, b: RangeKey) => {
  for (const index of [0, 1, 2, 3] as const) {
    if (a[index] < b[index]) return -1;
    if (a[index] > b[index]) return 1;
  }
  return 0;
};

/** One page of child keys in (day, meal, kind, child) order. */
async function readRangeKeys(
  db: Database,
  input: IntakeRangeInput,
  memberId: LedgerPartyId,
  after: RangeKey | null,
  take: number,
) {
  const inRange = and(
    notDeleted(meal),
    gte(meal.date, input.from),
    lte(meal.date, input.to),
  );
  const beyond = (rank: number, child: AnyPgColumn): SQL | undefined =>
    after
      ? sql`(${meal.date}, ${meal.id}, ${rank}::int, ${child}) > (${after[0]}::date, ${after[1]}::uuid, ${after[2]}::int, ${after[3]}::uuid)`
      : undefined;
  const kinds = input.sourceKinds;
  const foodKinds = (
    kinds ?? (["product", "ingredient", "manual"] as const)
  ).flatMap((kind) => (kind === "recipe" ? [] : [kind]));
  const sourceMeal = alias(meal, "IntakeSourceMeal");
  const [foods, portions] = await Promise.all([
    foodKinds.length
      ? getDb(db)
          .select({
            date: meal.date,
            mealId: meal.id,
            childId: mealFoodEntry.id,
          })
          .from(mealFoodEntry)
          .innerJoin(meal, eq(mealFoodEntry.mealId, meal.id))
          .where(
            and(
              inRange,
              notDeleted(mealFoodEntry),
              eq(mealFoodEntry.ledgerPartyId, memberId),
              inArray(mealFoodEntry.sourceKind, foodKinds),
              beyond(KIND_RANK.food, mealFoodEntry.id),
            ),
          )
          .orderBy(asc(meal.date), asc(meal.id), asc(mealFoodEntry.id))
          .limit(take)
      : [],
    !kinds || kinds.includes("recipe")
      ? getDb(db)
          .select({
            date: meal.date,
            mealId: meal.id,
            childId: mealRecipe.id,
          })
          .from(mealRecipePortion)
          .innerJoin(meal, eq(mealRecipePortion.mealId, meal.id))
          .innerJoin(
            mealRecipe,
            and(
              eq(mealRecipePortion.mealRecipeId, mealRecipe.id),
              notDeleted(mealRecipe),
            ),
          )
          .innerJoin(
            sourceMeal,
            and(eq(mealRecipe.mealId, sourceMeal.id), notDeleted(sourceMeal)),
          )
          .innerJoin(
            recipe,
            and(eq(mealRecipe.recipeId, recipe.id), notDeleted(recipe)),
          )
          .where(
            and(
              inRange,
              notDeleted(mealRecipePortion),
              eq(mealRecipePortion.ledgerPartyId, memberId),
              beyond(KIND_RANK.recipePortion, mealRecipe.id),
            ),
          )
          .orderBy(asc(meal.date), asc(meal.id), asc(mealRecipe.id))
          .limit(take)
      : [],
  ]);
  const keyed = (
    rank: number,
    rows: { date: string; mealId: string; childId: string }[],
  ) => rows.map((row): RangeKey => [row.date, row.mealId, rank, row.childId]);
  return [
    ...keyed(KIND_RANK.food, foods),
    ...keyed(KIND_RANK.recipePortion, portions),
  ]
    .sort(compareKeys)
    .slice(0, take);
}

/**
 * One person's entries across a range, oldest day first. Every page of a walk
 * resolves intake states at the first page's instant; amounts and catalog
 * values are current, since nutrition is always computed on read.
 */
export async function readIntakeRange(
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  input: IntakeRangeInput,
  options?: {
    asOf?: Date;
    recipeCosting?: Pick<RecipeCostingService, "computeTotalsWithDecisions">;
  },
): Promise<IntakeRangeOut> {
  if (input.from > input.to)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "The range's first day must not be after its last day.",
    );
  if (shiftPlainDate(input.from, MAX_INTAKE_RANGE_DAYS - 1) < input.to)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Choose a range of at most ${MAX_INTAKE_RANGE_DAYS} days.`,
    );
  const inputs = await sha256CanonicalJson([
    input.partyId,
    input.from,
    input.to,
    [...new Set(input.sourceKinds)].sort(),
  ]);
  const resumed = (() => {
    if (!input.cursor) return null;
    try {
      const cursor = rangeCursor.decode(input.cursor);
      if (cursor.inputs === inputs) return cursor;
    } catch {
      // Reported below with every other unusable cursor.
    }
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "This cursor belongs to a different intake range. Start again without it.",
    );
  })();
  const memberId = await resolveOrThrow(db, "ledgerParty", input.partyId);
  const clock = createIntakeClock(resumed?.asOf ?? options?.asOf);
  const keys = await readRangeKeys(
    db,
    input,
    memberId,
    resumed?.after ?? null,
    input.limit + 1,
  );
  const page = keys.slice(0, input.limit);
  const last = page.at(-1);
  const rows = await getMealNutritionRows(db, {
    dates: [...new Set(page.map(([date]) => date))],
    memberId,
  });
  // Only the page's own rows are worth hydrating.
  const wanted = new Set(
    page.map(([, mealId, kind, childId]) => `${kind}:${mealId}:${childId}`),
  );
  const pageRows = {
    meals: rows.meals,
    foods: rows.foods.filter((row) =>
      wanted.has(`${KIND_RANK.food}:${row.entry.mealId}:${row.entry.id}`),
    ),
    portions: rows.portions.filter((row) =>
      wanted.has(
        `${KIND_RANK.recipePortion}:${row.mealId}:${row.mealRecipeId}`,
      ),
    ),
  };
  const hydrated = await hydrateMealNutritionRows(
    db,
    pageRows,
    usdaClient,
    options?.recipeCosting,
  );
  const foodByKey = new Map<string, MealNutritionFood>();
  for (const day of nutritionRowsByDate(pageRows).values())
    for (const person of assembleMealNutrition(day, hydrated, clock).people)
      for (const food of person.foods)
        foodByKey.set(
          diaryEntryRefKey(entryRefOf(food, person.eater.id)),
          food,
        );
  const mealCode = new Map(
    [...hydrated.mealsByInternalId].map(([id, row]) => [id, row.id]),
  );
  return {
    partyId: input.partyId,
    from: input.from,
    to: input.to,
    asOf: clock.asOf,
    items: page.flatMap(([date, mealId, kind, childId]) => {
      const code = mealCode.get(mealId);
      if (!code) return [];
      const food = foodByKey.get(
        diaryEntryRefKey(
          kind === KIND_RANK.food
            ? {
                entryKind: "food",
                id: mealFoodEntryId.parse(childId),
              }
            : {
                entryKind: "recipePortion",
                mealRecipeId: mealRecipeId.parse(childId),
                mealId: code,
                ledgerPartyId: input.partyId,
              },
        ),
      );
      return food
        ? [
            {
              date,
              mealId: code,
              mealType: fieldValueOf(food.meal.fields.mealType),
              ...compactEntry(food, input.partyId, input.nutrition),
            },
          ]
        : [];
    }),
    nextCursor:
      keys.length > input.limit && last
        ? rangeCursor.encode({ inputs, asOf: clock.asOf, after: last })
        : null,
  };
}
