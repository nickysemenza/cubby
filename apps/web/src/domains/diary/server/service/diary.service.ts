import type { DayCompletenessReview } from "@cubby/schemas/coaching";
import {
  type CompactNutrientEstimate,
  type DiaryCalorieContributor,
  type DiaryCalorieContributors,
  type DiaryCalorieGapReason,
  type DiaryCombinationSuggestion,
  type DiaryFoodDraft,
  type DiaryFoodSource,
  type DiaryFoodSuggestion,
  type DiaryMacros,
  diaryMacroKeys,
  type DiaryHistorySubject,
  type DiaryPersonHistory,
  type DiaryRecentFood,
  type DiaryRecipeSuggestion,
  type DiaryTargets,
  type DiaryUsualAmount,
  type DiaryWeekDay,
} from "@cubby/schemas/diary";
import type {
  IngredientShortcode,
  LedgerPartyShortcode,
  ProductShortcode,
  RecipeId,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { MealNutritionFood, MealNutritionOut } from "@cubby/schemas/meal";
import type { MealType } from "@cubby/schemas/meal-classification";
import type { MealFoodAmount } from "@cubby/schemas/meal-shared";
import {
  estimateCoverage,
  hasKnownEstimate,
  type MeasureEstimate,
  type NutritionTotals,
} from "@cubby/schemas/nutrition";
import { TIER1_NUTRIENT_KEYS } from "@cubby/schemas/usda-food";
import { groupBy } from "es-toolkit";

import {
  type DiaryFoodRow,
  type DiaryHistoryRow,
  historySubjectKey,
  type UsualServingRow,
} from "~/domains/diary/server/repo/reads";
import type { DiaryRecipeRow } from "~/domains/diary/server/repo/recipe-reads";
import { diaryGapReasonLabel } from "~/domains/diary/server/service/diary-insights";
import { intakeSupportsGoals } from "~/domains/meal/intake-evidence";
import {
  draftEvidence,
  publicEvidence,
} from "~/domains/meal/server/repo/evidence";
import { plainDateDaysBetween } from "~/lib/household-date";
import {
  countsAsActualIntake,
  countsAsProjectedIntake,
} from "~/lib/meal-intake";
import {
  lastConfirmedAmount,
  learnUsualServing,
  type ServingObservation,
} from "~/lib/usual-serving";

/** One estimate as a number when exact, `pending`, null when unavailable, else bounds. */
export function compactEstimateValue(
  value: MeasureEstimate,
): CompactNutrientEstimate {
  if (value.status === "unavailable") return null;
  if (value.status === "pending") return "pending";
  const {
    alternativesCovered,
    alternativesTotal,
    inferredZero,
    supplementFdcIds,
  } = value.coverage;
  const gap = alternativesCovered !== alternativesTotal;
  if (
    !gap &&
    !inferredZero &&
    !supplementFdcIds?.length &&
    value.status === "complete" &&
    (value.upper === null || value.upper === value.lower)
  )
    return value.lower;
  return {
    lower: value.lower,
    upper: value.upper,
    partial: value.status === "partial",
    ...(gap ? { alternativesCovered, alternativesTotal } : {}),
    ...(supplementFdcIds?.length ? { supplementFdcIds } : {}),
    ...(inferredZero ? { inferredZero } : {}),
  };
}

const additionalNutrients = TIER1_NUTRIENT_KEYS.filter(
  (key) => !diaryMacroKeys.some((macro) => macro === key),
);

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

function certainNutrition(foods: readonly MealNutritionFood[]) {
  const amounts: Record<string, number> = {};
  for (const food of foods) {
    for (const key of TIER1_NUTRIENT_KEYS) {
      const estimate = food.totals.nutrition[key];
      if (
        hasKnownEstimate(estimate) &&
        intakeSupportsGoals(estimate, food.isEstimate, food.totals.stale)
      ) {
        amounts[key] = (amounts[key] ?? 0) + estimate.lower;
      }
    }
  }
  return amounts;
}

export interface DiaryDayCoaching {
  review: {
    completeness: DayCompletenessReview;
    note: string | null;
    reviewedAt: Date;
  } | null;
  targets: DiaryTargets | null;
}

function calorieContributor(food: MealNutritionFood): DiaryCalorieContributor {
  const kcal = food.totals.nutrition.kcal;
  const coverage = estimateCoverage(kcal);
  const gapReasons: DiaryCalorieGapReason[] = [];
  if (kcal.status === "pending") gapReasons.push(kcal.reason);
  if (kcal.status === "unavailable" && kcal.reason !== "not_applicable") {
    gapReasons.push(
      kcal.reason === "yield_missing" ? "yield_missing" : "no_data",
    );
  }
  if (kcal.status === "partial") gapReasons.push("partial");
  if (
    coverage?.alternativesCovered != null &&
    coverage.alternativesTotal != null &&
    coverage.alternativesCovered < coverage.alternativesTotal
  ) {
    gapReasons.push("missing_alternatives");
  }
  if (food.isEstimate) gapReasons.push("estimated");
  return {
    mealId: food.meal.id,
    name: food.name,
    intakeState: food.intakeState,
    kcal: compactEstimateValue(kcal),
    gapReasons,
    gapReasonLabels: gapReasons.map(diaryGapReasonLabel),
  };
}

function calorieContributors(
  foods: readonly MealNutritionFood[],
): DiaryCalorieContributors {
  const lower = (food: MealNutritionFood) => {
    const estimate = food.totals.nutrition.kcal;
    return hasKnownEstimate(estimate) ? estimate.lower : 0;
  };
  const largest = foods
    .filter((food) => lower(food) > 0)
    .sort(
      (a, b) =>
        lower(b) - lower(a) ||
        Number(countsAsActualIntake(b.intakeState)) -
          Number(countsAsActualIntake(a.intakeState)) ||
        a.name.localeCompare(b.name),
    )
    .slice(0, 3)
    .map(calorieContributor);
  const gaps = foods
    .map(calorieContributor)
    .filter((row) => row.gapReasons.length > 0)
    .sort(
      (a, b) =>
        Number(a.kcal !== null && a.kcal !== "pending") -
          Number(b.kcal !== null && b.kcal !== "pending") ||
        a.name.localeCompare(b.name),
    );
  return { largest, gaps: gaps.slice(0, 3), gapCount: gaps.length };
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
  const actualFoods = foods.filter((food) =>
    countsAsActualIntake(food.intakeState),
  );
  const projectedFoods = foods.filter((food) =>
    countsAsProjectedIntake(food.intakeState),
  );
  const eaten = actualFoods.length;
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
    certainNutrition: certainNutrition(actualFoods),
    projectedNutrition: person
      ? macros(person.projectedTotals)
      : UNKNOWN_MACROS,
    ...(person && projectedFoods.length > 0
      ? {
          nutrients: additionalNutrients.map((key) => ({
            key,
            actual: compactEstimateValue(person.totals.nutrition[key]),
            projected: compactEstimateValue(
              person.projectedTotals.nutrition[key],
            ),
          })),
        }
      : {}),
    ...(projectedFoods.length > 0
      ? {
          contributors: {
            actual: calorieContributors(actualFoods),
            projected: calorieContributors(projectedFoods),
          },
        }
      : {}),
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
  fdcId?: number;
}): string {
  if (row.sourceKind === "product") return `product:${row.productId}`;
  if (row.sourceKind === "ingredient") return `ingredient:${row.ingredientId}`;
  if (row.fdcId) return `usda:${row.fdcId}`;
  return `manual:${row.name.trim().toLowerCase()}`;
}

function sourceOf(row: DiaryFoodRow): DiaryFoodSource {
  if (row.sourceKind === "product")
    return { sourceKind: "product", productId: row.productId! };
  if (row.sourceKind === "ingredient")
    return { sourceKind: "ingredient", ingredientId: row.ingredientId! };
  return {
    sourceKind: "manual",
    name: row.name,
    nutrients: row.nutrients!,
    ...(row.fdcId ? { fdcId: row.fdcId } : {}),
  };
}

function draftOf(
  row: DiaryFoodRow,
  ledgerPartyId: LedgerPartyShortcode,
  amount: MealFoodAmount | null,
): DiaryFoodDraft | null {
  const repeated = draftEvidence(
    row.evidence,
    row.amount?.value === amount?.value && row.amount?.unit === amount?.unit,
  );
  const common = {
    ledgerPartyId,
    isEstimate: row.isEstimate,
    ...(repeated ? { evidence: repeated } : {}),
  };
  if (row.sourceKind === "manual")
    return row.nutrients && row.name.trim()
      ? {
          ...common,
          sourceKind: "manual",
          ...(row.fdcId
            ? {
                fdcId: row.fdcId,
                portionDescription:
                  row.amount?.value === amount?.value &&
                  row.amount?.unit === amount?.unit
                    ? row.portionDescription
                    : undefined,
              }
            : {}),
          name: row.name.trim(),
          nutrients: row.nutrients,
          amount,
        }
      : null;
  if (!amount) return null;
  return row.sourceKind === "product"
    ? { ...common, sourceKind: "product", productId: row.productId!, amount }
    : {
        ...common,
        sourceKind: "ingredient",
        ingredientId: row.ingredientId!,
        amount,
      };
}

/** Days over which a past entry's weight halves. */
const RECENCY_HALF_LIFE_DAYS = 21;
/** Weight of an entry logged in another meal slot relative to this slot. */
const OTHER_SLOT_WEIGHT = 0.3;
const FREQUENT_MIN_ENTRIES = 3;

const counted = (row: ServingObservation) => row.intakeState !== "skipped";

/**
 * Group a person's past entries by what was eaten and order the groups for one
 * slot: each non-skipped entry adds a recency-decayed weight, full in this
 * slot and reduced in others. Anything already in the target day's slot is
 * excluded. Rows arrive, and stay within each group, newest first.
 */
function rankRepeats<Row extends ServingObservation>(params: {
  rows: readonly Row[];
  keyOf: (row: Row) => string;
  mealType: MealType;
  date: string;
}): { key: string; rows: Row[]; inSlot: Row[] }[] {
  const already = new Set(
    params.rows
      .filter(
        (row) => row.date === params.date && row.mealType === params.mealType,
      )
      .map(params.keyOf),
  );
  const groups = new Map<string, Row[]>();
  for (const row of params.rows) {
    if (!counted(row) || row.date > params.date) continue;
    const key = params.keyOf(row);
    if (already.has(key)) continue;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups]
    .map(([key, rows]) => {
      let score = 0;
      for (const row of rows) {
        const age = Math.max(0, plainDateDaysBetween(row.date, params.date));
        score +=
          (row.mealType === params.mealType ? 1 : OTHER_SLOT_WEIGHT) *
          0.5 ** (age / RECENCY_HALF_LIFE_DAYS);
      }
      return {
        key,
        rows,
        inSlot: rows.filter((row) => row.mealType === params.mealType),
        score,
      };
    })
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
}

const repeatReason = (rows: readonly unknown[]) =>
  rows.length >= FREQUENT_MIN_ENTRIES
    ? ("frequent" as const)
    : ("recent" as const);

// A generic manual label can stand for an entirely different food each time.
// Keep it in history without learning a recurring food or combination from it.
function isNamedFood(row: DiaryFoodRow) {
  return (
    row.sourceKind !== "manual" ||
    row.fdcId != null ||
    !/^(quick[ -]?add|new barcode food)$/i.test(row.name.trim())
  );
}

/** A person's direct foods for one slot, best first. Rows arrive newest first. */
export function rankFoodSuggestions(params: {
  rows: readonly DiaryFoodRow[];
  ledgerPartyId: LedgerPartyShortcode;
  mealType: MealType;
  date: string;
  limit: number;
}): DiaryFoodSuggestion[] {
  return rankRepeats({
    ...params,
    rows: params.rows.filter(isNamedFood),
    keyOf: foodSourceKey,
  })
    .flatMap(({ key, rows, inSlot }): DiaryFoodSuggestion[] => {
      const latest = rows[0]!;
      const learned = learnUsualServing(rows, params.mealType);
      // Manual nutrients describe one exact serving. Only catalog quantities can be substituted.
      const amount =
        latest.sourceKind === "manual"
          ? latest.amount
          : // A food only ever planned has no habit yet; draft what was planned.
            (learned ?? rows.find((row) => row.amount)?.amount ?? null);
      const draft = draftOf(latest, params.ledgerPartyId, amount);
      if (!draft) return [];
      return [
        {
          key,
          name: latest.name,
          source: sourceOf(latest),
          reason: repeatReason(rows),
          usualAmount: learned,
          timesLogged: rows.length,
          timesInMealType: inSlot.length,
          lastLoggedOn: latest.date,
          inventory: null,
          draft,
        },
      ];
    })
    .slice(0, params.limit);
}

/** A person's recipes for one slot, best first. Rows arrive newest first. */
export function rankRecipeSuggestions(params: {
  rows: readonly DiaryRecipeRow[];
  mealType: MealType;
  date: string;
  limit: number;
}): {
  recipeRowId: RecipeId;
  suggestion: Omit<DiaryRecipeSuggestion, "recentPreparation">;
}[] {
  return rankRepeats({ ...params, keyOf: (row) => row.recipe.recipeId })
    .slice(0, params.limit)
    .map(({ rows, inSlot }) => {
      const latest = rows[0]!;
      return {
        recipeRowId: latest.recipeRowId,
        suggestion: {
          ...latest.recipe,
          reason: repeatReason(rows),
          usualAmount: learnUsualServing(rows, params.mealType),
          timesLogged: rows.length,
          timesInMealType: inSlot.length,
          lastLoggedOn: latest.date,
        },
      };
    });
}

function recentSourceOf(row: DiaryFoodRow): DiaryRecentFood["source"] | null {
  if (row.sourceKind !== "manual") return sourceOf(row);
  if (!row.name.trim() || (!row.nutrients && !row.fdcId)) return null;
  // An entry without a named portion can still carry one in its evidence.
  const portionDescription =
    row.portionDescription ?? row.evidence?.serving?.unit;
  return {
    sourceKind: "manual",
    name: row.name.trim(),
    nutrients: row.nutrients ?? {},
    ...(row.fdcId
      ? {
          fdcId: row.fdcId,
          ...(portionDescription ? { portionDescription } : {}),
        }
      : {}),
  };
}

/**
 * What the household logged lately, once per food or recipe, in both orders.
 * One person's own foods and portions lead when given; nothing is dropped for
 * already being logged. Rows arrive newest first.
 */
export function recentFoods(params: {
  foods: readonly DiaryFoodRow[];
  recipes: readonly { recipeId: RecipeShortcode; name: string; date: string }[];
  ledgerPartyId?: LedgerPartyShortcode;
}): { recent: DiaryRecentFood[]; frequent: DiaryRecentFood[] } {
  const seen = new Map<string, { item: DiaryRecentFood; own: boolean }>();
  const add = (item: DiaryRecentFood, own: boolean) => {
    const prior = seen.get(item.key);
    if (!prior) {
      seen.set(item.key, { item, own });
      return;
    }
    seen.set(item.key, {
      own: prior.own || own,
      item: {
        ...(own && !prior.own ? item : prior.item),
        timesLogged: prior.item.timesLogged + 1,
        lastLoggedOn: prior.item.lastLoggedOn,
      },
    });
  };
  for (const row of params.foods) {
    const source = counted(row) ? recentSourceOf(row) : null;
    if (!source) continue;
    add(
      {
        key: foodSourceKey(row),
        name: row.name.trim(),
        source,
        amount: row.amount,
        amountLoggedBy: row.confirmed ? row.eaterId : null,
        isEstimate: row.isEstimate,
        evidence: publicEvidence(row.evidence),
        timesLogged: 1,
        lastLoggedOn: row.date,
      },
      row.eaterId === params.ledgerPartyId,
    );
  }
  for (const { recipeId, name, date } of params.recipes)
    add(
      {
        key: `recipe:${recipeId}`,
        name,
        source: { sourceKind: "recipe", recipeId },
        amount: null,
        amountLoggedBy: null,
        isEstimate: false,
        evidence: null,
        timesLogged: 1,
        lastLoggedOn: date,
      },
      false,
    );
  const byDate = (a: DiaryRecentFood, b: DiaryRecentFood) =>
    b.lastLoggedOn.localeCompare(a.lastLoggedOn);
  const all = [...seen.values()];
  return {
    recent: all
      .toSorted(
        (a, b) =>
          byDate(a.item, b.item) ||
          Number(b.own) - Number(a.own) ||
          b.item.timesLogged - a.item.timesLogged,
      )
      .map(({ item }) => item),
    frequent: all
      .toSorted(
        (a, b) =>
          b.item.timesLogged - a.item.timesLogged ||
          Number(b.own) - Number(a.own) ||
          byDate(a.item, b.item),
      )
      .map(({ item }) => item),
  };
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
      !isNamedFood(row) ||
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
    { latest: DiaryFoodRow[]; count: number }
  >();
  for (const rows of byMeal.values()) {
    const unique = new Map<string, DiaryFoodRow>();
    for (const row of rows) unique.set(foodSourceKey(row), row);
    if (unique.size < 2 || unique.size > MAX_COMBINATION_FOODS) continue;
    const keys = [...unique.keys()].sort();
    const signature = JSON.stringify(keys);
    const seen = bySignature.get(signature);
    if (seen) seen.count += 1;
    else
      bySignature.set(signature, {
        latest: keys.map((key) => unique.get(key)!),
        count: 1,
      });
  }
  return [...bySignature]
    .filter(([, group]) => group.count >= 2)
    .flatMap(([signature, group]): DiaryCombinationSuggestion[] => {
      // byMeal preserves newest-first insertion, so the first seen meal is latest.
      const { latest } = group;
      const drafts = latest.flatMap((row) => {
        const draft = draftOf(row, params.ledgerPartyId, row.amount);
        return draft ? [draft] : [];
      });
      if (drafts.length !== latest.length) return [];
      return [
        {
          key: signature,
          name: latest.map((row) => row.name).join(", "),
          timesLogged: group.count,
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
      typicalAmount: learnUsualServing(rows),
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

// ---------------------------------------------------------------------------
// Usual amounts
// ---------------------------------------------------------------------------

/** Habits drift, so this many recent days decide before older ones are read. */
const USUAL_AMOUNT_RECENT_DAYS = 90;

/** One answer per requested subject and person, null where there is no habit. */
export function usualAmounts(params: {
  rows: readonly UsualServingRow[];
  subjects: readonly DiaryHistorySubject[];
  ledgerPartyIds: readonly LedgerPartyShortcode[];
  mealType?: MealType;
  today: string;
}): DiaryUsualAmount[] {
  const pairKey = (subject: string, party: string) => `${subject}|${party}`;
  const byPair = groupBy(params.rows, (row) =>
    pairKey(row.subjectKey, row.ledgerPartyId),
  );
  const subjects = new Map(
    params.subjects.map((subject) => [historySubjectKey(subject), subject]),
  );
  return [...subjects].flatMap(([key, subject]) =>
    [...new Set(params.ledgerPartyIds)].map((ledgerPartyId) => {
      const eaten = (byPair[pairKey(key, ledgerPartyId)] ?? []).filter((row) =>
        countsAsActualIntake(row.intakeState),
      );
      const recent = eaten.filter(
        (row) =>
          plainDateDaysBetween(row.date, params.today) <=
          USUAL_AMOUNT_RECENT_DAYS,
      );
      return {
        subject,
        ledgerPartyId,
        lastConfirmedAmount: lastConfirmedAmount(eaten),
        usualAmount:
          learnUsualServing(recent, params.mealType) ??
          learnUsualServing(eaten, params.mealType),
        timesEaten: eaten.length,
        lastEatenOn: eaten.reduce<string | null>(
          (latest, row) => (latest && latest > row.date ? latest : row.date),
          null,
        ),
      };
    }),
  );
}

// ---------------------------------------------------------------------------
// Edit impact
// ---------------------------------------------------------------------------

/** Who ate a food directly, and when, for the people the caller may read. */
export function editImpactPeople(
  rows: readonly DiaryHistoryRow[],
  mayRead: ReadonlySet<string>,
) {
  const eaten = rows.filter((row) => countsAsActualIntake(row.intakeState));
  const spanOf = (group: readonly DiaryHistoryRow[]) => {
    const dates = group.map((row) => row.date).sort();
    return { firstDate: dates[0]!, lastDate: dates.at(-1)! };
  };
  return {
    totalDirectServings: eaten.length,
    affectedMembers: Object.values(groupBy(eaten, (row) => row.eaterId))
      .filter((group) => mayRead.has(group[0]!.eaterId))
      .map((group) => ({
        eater: { id: group[0]!.eaterId, name: group[0]!.eaterName },
        servings: group.length,
        ...spanOf(group),
      }))
      .sort(
        (a, b) =>
          b.servings - a.servings || a.eater.name.localeCompare(b.eater.name),
      ),
    dateSpan: eaten.length ? spanOf(eaten) : null,
  };
}
