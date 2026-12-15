import type { DayCompletenessReview } from "@cubby/schemas/coaching";
import {
  type CompactNutrientEstimate,
  type DiaryCombinationSuggestion,
  type DiaryFoodDraft,
  type DiaryFoodSource,
  type DiaryFoodSuggestion,
  type DiaryMacros,
  diaryMacroKeys,
  type DiaryPersonHistory,
  type DiaryTargets,
  type DiaryWeekDay,
} from "@cubby/schemas/diary";
import type {
  IngredientShortcode,
  LedgerPartyShortcode,
  ProductShortcode,
} from "@cubby/schemas/identifiers";
import type { MealNutritionOut } from "@cubby/schemas/meal";
import type { MealType } from "@cubby/schemas/meal-classification";
import type { MealFoodAmount } from "@cubby/schemas/meal-shared";
import type {
  MeasureEstimate,
  NutritionTotals,
} from "@cubby/schemas/nutrition";

import { plainDateDaysBetween } from "~/lib/household-date";
import { countsAsActualIntake } from "~/lib/meal-intake";
import type {
  DiaryFoodRow,
  DiaryHistoryRow,
} from "~/server/domains/diary/repo/reads";

/** One estimate as a number when exact, `pending`, null when unavailable, else bounds. */
export function compactEstimateValue(
  value: MeasureEstimate,
): CompactNutrientEstimate {
  if (value.status === "unavailable") return null;
  if (value.status === "pending") return "pending";
  if (
    value.status === "complete" &&
    (value.upper === null || value.upper === value.lower)
  )
    return value.lower;
  return {
    lower: value.lower,
    upper: value.upper,
    partial: value.status === "partial",
  };
}

const UNKNOWN_MACROS: DiaryMacros = {
  kcal: null,
  protein: null,
  carbs: null,
  fat: null,
  fiber: null,
};

function macros(totals: NutritionTotals): DiaryMacros {
  return Object.fromEntries(
    diaryMacroKeys.map((key) => [
      key,
      compactEstimateValue(totals.nutrition[key]),
    ]),
  ) as DiaryMacros;
}

export interface DiaryDayCoaching {
  review: {
    completeness: DayCompletenessReview;
    note: string | null;
    reviewedAt: Date;
  } | null;
  targets: DiaryTargets | null;
}

/** One person's diary day from the household nutrition read for that date. */
export function diaryDay(params: {
  date: string;
  summary: MealNutritionOut | undefined;
  ledgerPartyId: LedgerPartyShortcode;
  mealTypeByMealId: ReadonlyMap<string, MealType | null>;
  coaching: DiaryDayCoaching;
}): DiaryWeekDay {
  const person = params.summary?.people.find(
    (candidate) => candidate.eater.id === params.ledgerPartyId,
  );
  const foods = person?.foods ?? [];
  const eaten = foods.filter((food) =>
    countsAsActualIntake(food.intakeState),
  ).length;
  const planned = foods.filter((food) => food.intakeState === "planned").length;
  const skipped = foods.filter((food) => food.intakeState === "skipped").length;
  const slotCounts = new Map<MealType | null, number>();
  for (const food of foods) {
    const slot = params.mealTypeByMealId.get(food.meal.id) ?? null;
    slotCounts.set(slot, (slotCounts.get(slot) ?? 0) + 1);
  }
  return {
    date: params.date,
    status:
      eaten > 0 && planned > 0
        ? "partial"
        : eaten > 0
          ? "logged"
          : planned > 0
            ? "planned"
            : "empty",
    entries: foods.length,
    eaten,
    planned,
    skipped,
    hasEstimates: person?.hasEstimates ?? false,
    projectedHasEstimates: person?.projectedHasEstimates ?? false,
    nutrition: person ? macros(person.totals) : UNKNOWN_MACROS,
    projectedNutrition: person
      ? macros(person.projectedTotals)
      : UNKNOWN_MACROS,
    mealTypes: [...slotCounts]
      .map(([mealType, entries]) => ({ mealType, entries }))
      .sort((a, b) => slotRank(a.mealType) - slotRank(b.mealType)),
    review: params.coaching.review,
    targets: params.coaching.targets,
  };
}

const SLOT_ORDER: readonly (MealType | null)[] = [
  "breakfast",
  "brunch",
  "lunch",
  "snack",
  "dinner",
  "dessert",
  null,
];
const slotRank = (slot: MealType | null) => SLOT_ORDER.indexOf(slot);

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------

/** Stable identity of a direct food source across entries. */
function foodSourceKey(row: {
  sourceKind: DiaryFoodRow["sourceKind"];
  productId: ProductShortcode | null;
  ingredientId: IngredientShortcode | null;
  name: string;
}): string {
  if (row.sourceKind === "product") return `product:${row.productId}`;
  if (row.sourceKind === "ingredient") return `ingredient:${row.ingredientId}`;
  return `manual:${row.name.trim().toLowerCase()}`;
}

function sourceOf(row: DiaryFoodRow): DiaryFoodSource {
  if (row.sourceKind === "product")
    return { sourceKind: "product", productId: row.productId! };
  if (row.sourceKind === "ingredient")
    return { sourceKind: "ingredient", ingredientId: row.ingredientId! };
  return { sourceKind: "manual", name: row.name, nutrients: row.nutrients! };
}

function draftOf(
  row: DiaryFoodRow,
  ledgerPartyId: LedgerPartyShortcode,
  amount: MealFoodAmount | null,
): DiaryFoodDraft | null {
  const isEstimate = row.isEstimate;
  if (row.sourceKind === "manual")
    return row.nutrients && row.name.trim()
      ? {
          sourceKind: "manual",
          ledgerPartyId,
          name: row.name.trim(),
          nutrients: row.nutrients,
          amount,
          isEstimate,
        }
      : null;
  if (!amount) return null;
  return row.sourceKind === "product"
    ? {
        sourceKind: "product",
        ledgerPartyId,
        productId: row.productId!,
        amount,
        isEstimate,
      }
    : {
        sourceKind: "ingredient",
        ledgerPartyId,
        ingredientId: row.ingredientId!,
        amount,
        isEstimate,
      };
}

/** The amount logged most often; ties go to the most recent (rows are newest first). */
function usualAmount(
  amounts: readonly (MealFoodAmount | null)[],
): MealFoodAmount | null {
  const tally = new Map<string, { amount: MealFoodAmount; count: number }>();
  for (const amount of amounts) {
    if (!amount) continue;
    const key = `${amount.unit}|${amount.value}`;
    const seen = tally.get(key);
    if (seen) seen.count += 1;
    else tally.set(key, { amount, count: 1 });
  }
  let best: { amount: MealFoodAmount; count: number } | null = null;
  for (const candidate of tally.values())
    if (!best || candidate.count > best.count) best = candidate;
  return best?.amount ?? null;
}

/** Days over which a past entry's weight halves. */
const RECENCY_HALF_LIFE_DAYS = 21;
/** Weight of an entry logged in another meal slot relative to this slot. */
const OTHER_SLOT_WEIGHT = 0.3;
const FREQUENT_MIN_ENTRIES = 3;

const counted = (row: DiaryFoodRow) => row.intakeState !== "skipped";

/**
 * Rank a person's direct foods for one slot: each non-skipped entry adds a
 * recency-decayed weight, full in this slot and reduced in others. Sources
 * already on the target day's slot are excluded. Rows arrive newest first.
 */
export function rankFoodSuggestions(params: {
  rows: readonly DiaryFoodRow[];
  ledgerPartyId: LedgerPartyShortcode;
  mealType: MealType;
  date: string;
  limit: number;
  stock: (
    row: DiaryFoodRow,
  ) => { onHand: boolean; stockEntries: number } | null;
}): DiaryFoodSuggestion[] {
  const already = new Set(
    params.rows
      .filter(
        (row) => row.date === params.date && row.mealType === params.mealType,
      )
      .map(foodSourceKey),
  );
  const groups = new Map<string, DiaryFoodRow[]>();
  for (const row of params.rows) {
    if (!counted(row) || row.date > params.date) continue;
    const key = foodSourceKey(row);
    if (already.has(key)) continue;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const scored = [...groups].map(([key, rows]) => {
    let score = 0;
    for (const row of rows) {
      const age = Math.max(0, plainDateDaysBetween(row.date, params.date));
      score +=
        (row.mealType === params.mealType ? 1 : OTHER_SLOT_WEIGHT) *
        0.5 ** (age / RECENCY_HALF_LIFE_DAYS);
    }
    return { key, rows, score };
  });
  scored.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  return scored
    .flatMap(({ key, rows }): DiaryFoodSuggestion[] => {
      const latest = rows[0]!;
      const inSlot = rows.filter((row) => row.mealType === params.mealType);
      // Manual nutrients describe one exact serving. Only catalog quantities can be substituted.
      const amount =
        latest.sourceKind === "manual"
          ? latest.amount
          : usualAmount((inSlot.length ? inSlot : rows).map((r) => r.amount));
      const draft = draftOf(latest, params.ledgerPartyId, amount);
      if (!draft) return [];
      return [
        {
          key,
          name: latest.name,
          source: sourceOf(latest),
          reason: rows.length >= FREQUENT_MIN_ENTRIES ? "frequent" : "recent",
          usualAmount: amount,
          timesLogged: rows.length,
          timesInMealType: inSlot.length,
          lastLoggedOn: latest.date,
          inventory: params.stock(latest),
          draft,
        },
      ];
    })
    .slice(0, params.limit);
}

const MAX_COMBINATION_FOODS = 8;
const MAX_COMBINATIONS = 5;

/**
 * Sets of two or more direct foods this person logged together in this slot
 * on at least two meals. Drafts repeat the latest occurrence's amounts.
 */
export function findCombinations(params: {
  rows: readonly DiaryFoodRow[];
  ledgerPartyId: LedgerPartyShortcode;
  mealType: MealType;
  date: string;
}): DiaryCombinationSuggestion[] {
  const byMeal = new Map<string, DiaryFoodRow[]>();
  for (const row of params.rows) {
    if (
      row.mealType !== params.mealType ||
      !counted(row) ||
      row.date > params.date
    )
      continue;
    const group = byMeal.get(row.mealId);
    if (group) group.push(row);
    else byMeal.set(row.mealId, [row]);
  }
  const bySignature = new Map<
    string,
    { meals: DiaryFoodRow[][]; keys: string[] }
  >();
  for (const rows of byMeal.values()) {
    const unique = new Map<string, DiaryFoodRow>();
    for (const row of rows) unique.set(foodSourceKey(row), row);
    if (unique.size < 2 || unique.size > MAX_COMBINATION_FOODS) continue;
    const keys = [...unique.keys()].sort();
    const signature = keys.join("+");
    const seen = bySignature.get(signature);
    const ordered = keys.map((key) => unique.get(key)!);
    if (seen) seen.meals.push(ordered);
    else bySignature.set(signature, { meals: [ordered], keys });
  }
  return [...bySignature]
    .filter(([, group]) => group.meals.length >= 2)
    .flatMap(([signature, group]): DiaryCombinationSuggestion[] => {
      // byMeal preserves newest-first insertion, so meals[0] is the latest.
      const latest = group.meals[0]!;
      const drafts = latest.flatMap((row) => {
        const draft = draftOf(row, params.ledgerPartyId, row.amount);
        return draft ? [draft] : [];
      });
      if (drafts.length !== latest.length) return [];
      return [
        {
          key: signature,
          name: latest.map((row) => row.name).join(", "),
          timesLogged: group.meals.length,
          lastLoggedOn: latest[0]!.date,
          lastMealId: latest[0]!.mealId,
          foods: latest.map((row) => ({
            key: foodSourceKey(row),
            name: row.name,
            source: sourceOf(row),
            amount: row.amount,
          })),
          drafts,
        },
      ];
    })
    .sort(
      (a, b) =>
        b.timesLogged - a.timesLogged ||
        b.lastLoggedOn.localeCompare(a.lastLoggedOn),
    )
    .slice(0, MAX_COMBINATIONS);
}

// ---------------------------------------------------------------------------
// Food history
// ---------------------------------------------------------------------------

/** Median value within the most common unit. */
function typicalAmount(
  amounts: readonly (MealFoodAmount | null)[],
): MealFoodAmount | null {
  const byUnit = new Map<string, number[]>();
  for (const amount of amounts) {
    if (!amount) continue;
    const values = byUnit.get(amount.unit);
    if (values) values.push(amount.value);
    else byUnit.set(amount.unit, [amount.value]);
  }
  let unit: string | null = null;
  for (const [candidate, values] of byUnit)
    if (!unit || values.length > byUnit.get(unit)!.length) unit = candidate;
  if (!unit) return null;
  const values = byUnit.get(unit)!.toSorted((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  const value =
    values.length % 2
      ? values[middle]!
      : (values[middle - 1]! + values[middle]!) / 2;
  return { value, unit };
}

/** Group history rows (newest first) by eater. */
export function summarizeHistory(params: {
  rows: readonly DiaryHistoryRow[];
  windowDays: number;
  entriesPerPerson: number;
}): DiaryPersonHistory[] {
  const byEater = new Map<string, DiaryHistoryRow[]>();
  for (const row of params.rows) {
    const group = byEater.get(row.eaterId);
    if (group) group.push(row);
    else byEater.set(row.eaterId, [row]);
  }
  const people = [...byEater.values()].map((rows): DiaryPersonHistory => {
    const eaten = rows.filter((row) => countsAsActualIntake(row.intakeState));
    const slots = new Map<MealType | null, number>();
    for (const row of rows) {
      if (row.intakeState === "skipped") continue;
      slots.set(row.mealType, (slots.get(row.mealType) ?? 0) + 1);
    }
    const first = rows[0]!;
    return {
      eater: { id: first.eaterId, name: first.eaterName },
      timesEaten: eaten.length,
      timesPlanned: rows.filter((row) => row.intakeState === "planned").length,
      firstEatenOn: eaten.at(-1)?.date ?? null,
      lastEatenOn: eaten[0]?.date ?? null,
      typicalAmount: typicalAmount(eaten.map((row) => row.amount)),
      perWeek: Math.round((eaten.length / (params.windowDays / 7)) * 100) / 100,
      mealTypes: [...slots]
        .map(([mealType, entries]) => ({ mealType, entries }))
        .sort((a, b) => slotRank(a.mealType) - slotRank(b.mealType)),
      entries: rows.slice(0, params.entriesPerPerson).map((row) => ({
        entryKind: row.entryKind,
        id: row.id,
        mealRecipeId: row.mealRecipeId,
        mealId: row.mealId,
        date: row.date,
        mealType: row.mealType,
        amount: row.amount,
        intakeState: row.intakeState,
      })),
      truncated: rows.length > params.entriesPerPerson,
    };
  });
  return people.sort(
    (a, b) =>
      b.timesEaten - a.timesEaten || a.eater.name.localeCompare(b.eater.name),
  );
}
