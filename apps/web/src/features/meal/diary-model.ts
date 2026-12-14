import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  IngredientShortcode,
  LedgerPartyShortcode,
  ProductShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type {
  MealFoodAmount,
  MealFoodNutrients,
  MealNutritionFood,
  MealNutritionPerson,
} from "@cubby/schemas/meal";
import {
  MEAL_TYPE_LABELS,
  MEAL_TYPE_START_MINUTES,
  mealTypeRank,
  type MealType,
} from "@cubby/schemas/meal-classification";
import {
  hasKnownEstimate,
  type MeasureEstimate,
  type NutritionTotals,
} from "@cubby/schemas/nutrition";
import type { NutrientKey } from "@cubby/usda";

import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { householdHour } from "~/lib/household-date";
import { aggregateTotals } from "~/lib/nutrition-estimates";

export type DiaryFoodStatus = "logged" | "assumed" | "planned" | "skipped";

export type DiaryMacroKey = "kcal" | "protein" | "carbs" | "fat" | "fiber";

export const DIARY_MACRO_META = [
  { key: "kcal", label: "Calories", shortLabel: "Cal", unit: "kcal" },
  { key: "protein", label: "Protein", shortLabel: "P", unit: "g" },
  { key: "carbs", label: "Carbs", shortLabel: "C", unit: "g" },
  { key: "fat", label: "Fat", shortLabel: "F", unit: "g" },
  { key: "fiber", label: "Fiber", shortLabel: "Fib", unit: "g" },
] as const satisfies readonly {
  key: DiaryMacroKey;
  label: string;
  shortLabel: string;
  unit: string;
}[];

export type DiaryTargets = {
  kcal: number | null;
  protein: number | null;
  carbs: number | null;
  fat: number | null;
  fiber: number | null;
  source: "program" | "local";
};

export type DiaryTargetsByParty = Readonly<
  Record<string, DiaryTargets | undefined>
>;

export type DiaryTimeContext = {
  today: string;
  /** Minutes past household midnight (0–1439). */
  nowMinutes: number;
};

export function currentHouseholdMinutes(now: Date = new Date()): number {
  return householdHour(now) * 60 + now.getMinutes();
}

/**
 * Forward-compatible intake status reader.
 *
 * When the server food contract starts returning an explicit `intakeStatus` /
 * `status` (`planned | logged | assumed | skipped`), honor it verbatim. Until
 * then, derive the honest status from date, slot start time, and source kind:
 * - Explicit food entries (`product`, `ingredient`, `manual`) count immediately
 *   on today or past days; future dates are planned.
 * - Recipe portions on future dates are planned; on today they remain planned
 *   until the slot's usual household mealtime, then assume eaten unless
 *   overridden; past dates stay logged.
 */
export function resolveFoodStatus(
  food: MealNutritionFood & {
    intakeStatus?: DiaryFoodStatus;
    status?: DiaryFoodStatus;
  },
  context: DiaryTimeContext,
): DiaryFoodStatus {
  const explicit = food.intakeStatus ?? food.status;
  if (
    explicit === "logged" ||
    explicit === "assumed" ||
    explicit === "planned" ||
    explicit === "skipped"
  ) {
    return explicit;
  }
  const date = food.meal.date;
  if (date > context.today) return "planned";
  if (date < context.today) return "logged";
  if (food.sourceKind !== "recipe") return "logged";
  const mealType = fieldValueOf(food.meal.fields.mealType);
  if (!mealType) return "assumed";
  const slotStart = MEAL_TYPE_START_MINUTES[mealType];
  return context.nowMinutes < slotStart ? "planned" : "assumed";
}

function statusCountsAsActual(status: DiaryFoodStatus): boolean {
  return status === "logged" || status === "assumed";
}

function statusCountsAsProjected(status: DiaryFoodStatus): boolean {
  return status === "logged" || status === "assumed" || status === "planned";
}

export const DIARY_STATUS_LABELS: Record<DiaryFoodStatus, string> = {
  logged: "Logged",
  assumed: "Assumed",
  planned: "Planned",
  skipped: "Skipped",
};

export type DiaryMacroBudgetRow = {
  key: DiaryMacroKey;
  label: string;
  shortLabel: string;
  unit: string;
  actual: MeasureEstimate;
  projected: MeasureEstimate;
  actualValue: number | null;
  projectedValue: number | null;
  target: number | null;
  /** Remaining vs actual (`target - actualValue`). Negative means over target. */
  remaining: number | null;
  /** Remaining vs projected (`target - projectedValue`). Negative means projected over target. */
  projectedRemaining: number | null;
  /** True when at least one counted food lacked data for this macro. */
  isPartial: boolean;
  /** True when foods exist, none had data for this macro (never treated as 0). */
  isMissing: boolean;
};

export type DiaryDayCompleteness =
  | "empty"
  | "planned_only"
  | "in_progress"
  | "partial_nutrients"
  | "complete";

export type DiaryPersonBudget = {
  eater: MealNutritionPerson["eater"];
  actualTotals: NutritionTotals;
  projectedTotals: NutritionTotals;
  macros: Record<DiaryMacroKey, DiaryMacroBudgetRow>;
  counts: Record<DiaryFoodStatus, number>;
  hasEstimates: boolean;
  missingNutrientFoods: number;
  completeness: DiaryDayCompleteness;
  targetSource: "program" | "local" | null;
};

export function estimateValue(estimate: MeasureEstimate): number | null {
  if (!hasKnownEstimate(estimate)) return null;
  return estimate.lower;
}

function emptyTotals(): NutritionTotals {
  return aggregateTotals([]);
}

export function computeDiaryPersonBudget(
  person: MealNutritionPerson | null,
  eater: MealNutritionPerson["eater"],
  targets: DiaryTargets | undefined,
  context: DiaryTimeContext,
  statusOverrides?: ReadonlyMap<string, DiaryFoodStatus>,
): DiaryPersonBudget {
  const counts: Record<DiaryFoodStatus, number> = {
    logged: 0,
    assumed: 0,
    planned: 0,
    skipped: 0,
  };
  const actualEntries: NutritionTotals[] = [];
  const projectedEntries: NutritionTotals[] = [];
  let hasEstimates = false;
  let missingNutrientFoods = 0;

  for (const food of person?.foods ?? []) {
    const key = diaryFoodKey(food);
    const status =
      statusOverrides?.get(key) ?? resolveFoodStatus(food, context);
    counts[status] += 1;
    if (status === "skipped") continue;
    if (food.isEstimate) hasEstimates = true;
    const kcal = food.totals.nutrition.kcal;
    if (!hasKnownEstimate(kcal) || kcal.status === "partial") {
      missingNutrientFoods += 1;
    }
    if (statusCountsAsActual(status)) {
      actualEntries.push(food.totals);
    }
    if (statusCountsAsProjected(status)) {
      projectedEntries.push(food.totals);
    }
  }

  const actualTotals =
    actualEntries.length > 0 ? aggregateTotals(actualEntries) : emptyTotals();
  const projectedTotals =
    projectedEntries.length > 0
      ? aggregateTotals(projectedEntries)
      : emptyTotals();

  const actualCount = counts.logged + counts.assumed;
  const projectedCount = actualCount + counts.planned;

  const macros = {} as Record<DiaryMacroKey, DiaryMacroBudgetRow>;
  for (const meta of DIARY_MACRO_META) {
    const actualEst = actualTotals.nutrition[meta.key as NutrientKey];
    const projectedEst = projectedTotals.nutrition[meta.key as NutrientKey];
    // Never turn missing nutrition on logged foods into 0. When zero foods are
    // logged, 0 is an honest empty tally (not missing data).
    const actualVal = actualCount === 0 ? 0 : estimateValue(actualEst);
    const projectedVal = projectedCount === 0 ? 0 : estimateValue(projectedEst);
    const target = targets?.[meta.key] ?? null;
    const isMissing = actualCount > 0 && actualVal == null;
    const isPartial =
      (actualCount > 0 && actualEst.status === "partial") ||
      (projectedCount > 0 && projectedEst.status === "partial") ||
      isMissing;
    macros[meta.key] = {
      ...meta,
      actual: actualEst,
      projected: projectedEst,
      actualValue: actualVal,
      projectedValue: projectedVal,
      target,
      remaining:
        target != null && actualVal != null ? target - actualVal : null,
      projectedRemaining:
        target != null && projectedVal != null ? target - projectedVal : null,
      isPartial,
      isMissing,
    };
  }

  let completeness: DiaryDayCompleteness;
  if (projectedCount === 0) {
    completeness = "empty";
  } else if (actualCount === 0 && counts.planned > 0) {
    completeness = "planned_only";
  } else if (missingNutrientFoods > 0) {
    completeness = "partial_nutrients";
  } else if (counts.planned > 0) {
    completeness = "in_progress";
  } else {
    completeness = "complete";
  }

  const hasAnyTarget =
    targets != null &&
    (targets.kcal != null ||
      targets.protein != null ||
      targets.carbs != null ||
      targets.fat != null ||
      targets.fiber != null);

  return {
    eater,
    actualTotals,
    projectedTotals,
    macros,
    counts,
    hasEstimates,
    missingNutrientFoods,
    completeness,
    targetSource: hasAnyTarget ? (targets?.source ?? null) : null,
  };
}

export function diaryFoodKey(food: MealNutritionFood): string {
  return food.sourceKind === "recipe"
    ? `recipe:${food.mealRecipeId}:${food.meal.id}`
    : `entry:${food.id}`;
}

type MealTypeFieldEnvelope = MealNutritionFood["meal"]["fields"]["mealType"];

export function sortMealsChronologically<
  T extends {
    id: string;
    name: string | null;
    fields: { mealType: MealTypeFieldEnvelope };
  },
>(meals: readonly T[]): T[] {
  return [...meals].sort((left, right) => {
    const rankDiff =
      mealTypeRank(fieldValueOf(left.fields.mealType)) -
      mealTypeRank(fieldValueOf(right.fields.mealType));
    if (rankDiff !== 0) return rankDiff;
    return (left.name ?? "").localeCompare(right.name ?? "");
  });
}

export function mealSlotDisplayName(meal: {
  name: string | null;
  fields: { mealType: MealTypeFieldEnvelope };
}): string {
  if (meal.name?.trim()) return meal.name.trim();
  const mealType = fieldValueOf(meal.fields.mealType);
  return mealType ? MEAL_TYPE_LABELS[mealType] : "Meal";
}

export function defaultSlotForHour(hour: number): MealType {
  if (hour < 10) return "breakfast";
  if (hour < 12) return "brunch";
  if (hour < 15) return "lunch";
  if (hour < 17) return "snack";
  if (hour < 21) return "dinner";
  return "snack";
}

// ── Recent & Frequent food extraction ────────────────────────────────────────

export type RecentFoodItem =
  | {
      key: string;
      sourceKind: "product";
      productId: ProductShortcode;
      name: string;
      amount: MealFoodAmount | null;
      isEstimate: boolean;
      count: number;
      lastDate: string;
      eaterIds: LedgerPartyShortcode[];
    }
  | {
      key: string;
      sourceKind: "ingredient";
      ingredientId: IngredientShortcode;
      name: string;
      amount: MealFoodAmount | null;
      isEstimate: boolean;
      count: number;
      lastDate: string;
      eaterIds: LedgerPartyShortcode[];
    }
  | {
      key: string;
      sourceKind: "manual";
      name: string;
      amount: MealFoodAmount | null;
      nutrients: MealFoodNutrients;
      isEstimate: boolean;
      count: number;
      lastDate: string;
      eaterIds: LedgerPartyShortcode[];
    }
  | {
      key: string;
      sourceKind: "recipe";
      recipeId: RecipeShortcode;
      name: string;
      count: number;
      lastDate: string;
      eaterIds: LedgerPartyShortcode[];
    };

type MealRangeRow = Pick<
  ListRowOf<"meal">,
  "id" | "date" | "foodEntries" | "recipes"
>;

/**
 * Extract recent and frequent foods from a rolling window of meals (from
 * `meal.getByDateRange`). Prioritizes items eaten by `preferredEaterId` when
 * set, while retaining household staples.
 */
export function extractRecentAndFrequentFoods(
  meals: readonly MealRangeRow[],
  preferredEaterId: LedgerPartyShortcode | null,
): { recent: RecentFoodItem[]; frequent: RecentFoodItem[] } {
  const byKey = new Map<string, RecentFoodItem>();

  // Walk newest-first so the first seen amount/nutrients is the most recent.
  const ordered = [...meals].sort((a, b) => b.date.localeCompare(a.date));

  for (const m of ordered) {
    for (const entry of m.foodEntries) {
      let key: string | null = null;
      let candidate: RecentFoodItem | null = null;
      if (entry.sourceKind === "product" && entry.productId) {
        key = `product:${entry.productId}`;
        candidate = {
          key,
          sourceKind: "product",
          productId: entry.productId,
          name: entry.name,
          amount: entry.amount,
          isEstimate: entry.isEstimate,
          count: 1,
          lastDate: m.date,
          eaterIds: [entry.ledgerPartyId],
        };
      } else if (entry.sourceKind === "ingredient" && entry.ingredientId) {
        key = `ingredient:${entry.ingredientId}`;
        candidate = {
          key,
          sourceKind: "ingredient",
          ingredientId: entry.ingredientId,
          name: entry.name,
          amount: entry.amount,
          isEstimate: entry.isEstimate,
          count: 1,
          lastDate: m.date,
          eaterIds: [entry.ledgerPartyId],
        };
      } else if (entry.sourceKind === "manual" && entry.nutrients) {
        const normalized = entry.name.trim().toLowerCase();
        if (!normalized) continue;
        key = `manual:${normalized}`;
        candidate = {
          key,
          sourceKind: "manual",
          name: entry.name.trim(),
          amount: entry.amount,
          nutrients: entry.nutrients,
          isEstimate: entry.isEstimate,
          count: 1,
          lastDate: m.date,
          eaterIds: [entry.ledgerPartyId],
        };
      }
      if (!key || !candidate) continue;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, candidate);
      } else {
        const hadPreferredBefore =
          preferredEaterId != null &&
          existing.eaterIds.includes(preferredEaterId);
        existing.count += 1;
        if (m.date > existing.lastDate) existing.lastDate = m.date;
        if (!existing.eaterIds.includes(entry.ledgerPartyId)) {
          existing.eaterIds.push(entry.ledgerPartyId);
        }
        // Prefer the active member's most recent portion size if we hadn't seen theirs yet.
        if (
          preferredEaterId &&
          entry.ledgerPartyId === preferredEaterId &&
          !hadPreferredBefore &&
          existing.sourceKind === candidate.sourceKind
        ) {
          existing.amount = entry.amount;
        }
      }
    }

    for (const mr of m.recipes) {
      const key = `recipe:${mr.recipeId}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          key,
          sourceKind: "recipe",
          recipeId: mr.recipeId,
          name: mr.recipe.name,
          count: 1,
          lastDate: m.date,
          eaterIds: [],
        });
      } else {
        existing.count += 1;
        if (m.date > existing.lastDate) existing.lastDate = m.date;
      }
    }
  }

  const all = [...byKey.values()];
  const eaterBoost = (item: RecentFoodItem) =>
    preferredEaterId && item.eaterIds.includes(preferredEaterId) ? 1 : 0;

  const recent = [...all].sort((a, b) => {
    const dateDiff = b.lastDate.localeCompare(a.lastDate);
    if (dateDiff !== 0) return dateDiff;
    const boostDiff = eaterBoost(b) - eaterBoost(a);
    if (boostDiff !== 0) return boostDiff;
    return b.count - a.count;
  });

  const frequent = [...all].sort((a, b) => {
    const scoreA = a.count + eaterBoost(a) * 0.5;
    const scoreB = b.count + eaterBoost(b) * 0.5;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return b.lastDate.localeCompare(a.lastDate);
  });

  return { recent, frequent };
}

// ── Voice / natural-text food estimate parser ────────────────────────────────

export type ParsedFoodDraft = {
  id: string;
  name: string;
  amount: MealFoodAmount | null;
  kcal: string;
  protein: string;
  carbs: string;
  fat: string;
  fiber: string;
  isEstimate: boolean;
  /** True when the user stated at least one macro in the phrase. */
  hasParsedMacros: boolean;
};

const KNOWN_UNITS = new Set([
  "g",
  "gram",
  "grams",
  "kg",
  "oz",
  "ounce",
  "ounces",
  "lb",
  "lbs",
  "ml",
  "l",
  "cup",
  "cups",
  "tbsp",
  "tablespoon",
  "tablespoons",
  "tsp",
  "teaspoon",
  "teaspoons",
  "serving",
  "servings",
  "slice",
  "slices",
  "piece",
  "pieces",
  "scoop",
  "scoops",
  "bowl",
  "bowls",
  "plate",
  "can",
  "bottle",
  "bar",
  "egg",
  "eggs",
]);

function normalizeUnit(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower === "gram" || lower === "grams") return "g";
  if (lower === "ounce" || lower === "ounces") return "oz";
  if (lower === "lbs") return "lb";
  if (lower === "cups") return "cup";
  if (lower === "tablespoon" || lower === "tablespoons") return "tbsp";
  if (lower === "teaspoon" || lower === "teaspoons") return "tsp";
  if (lower === "servings") return "serving";
  if (lower === "slices") return "slice";
  if (lower === "pieces") return "piece";
  if (lower === "scoops") return "scoop";
  if (lower === "bowls") return "bowl";
  return lower;
}

function parseNumberToken(text: string): number | null {
  const mixed = text.match(/^(\d+)\s+(\d+)\/(\d+)$/);
  if (mixed) {
    const whole = Number(mixed[1]);
    const num = Number(mixed[2]);
    const den = Number(mixed[3]);
    return den > 0 ? whole + num / den : null;
  }
  const frac = text.match(/^(\d+)\/(\d+)$/);
  if (frac) {
    const num = Number(frac[1]);
    const den = Number(frac[2]);
    return den > 0 ? num / den : null;
  }
  const n = Number(text);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Parse a spoken or typed food phrase into structured editable draft entries.
 *
 * Intentionally never fabricates calories or macros that were not stated —
 * it extracts any stated quantity and inline macros (`450 kcal`, `30g protein`,
 * `40c`, `15f`, `8g fiber`) and hands the structured draft to the correction
 * UI so the member confirms or adjusts before saving.
 */
export function parseVoiceOrTextFoodEstimate(
  transcript: string,
): ParsedFoodDraft[] {
  const cleaned = transcript.trim();
  if (!cleaned) return [];

  const segments = cleaned
    .split(/(?:\n|;|,(?!\d)|\band\b|\bplus\b|\bwith\b(?=\s+\d))/iu)
    .map((part) => part.trim())
    .filter(Boolean);

  return segments.map((segment, index) => {
    let working = segment
      .replace(
        /^(?:i\s+(?:had|ate|logged)\s+|about\s+|roughly\s+|around\s+)/iu,
        "",
      )
      .trim();

    let kcal = "";
    let protein = "";
    let carbs = "";
    let fat = "";
    let fiber = "";

    const extract = (pattern: RegExp, assign: (value: string) => void) => {
      const match = working.match(pattern);
      if (match?.[1]) {
        assign(match[1]);
        working = working.replace(match[0], " ").replace(/\s+/g, " ").trim();
      }
    };

    extract(
      /(?:~|about\s+)?(\d+(?:\.\d+)?)\s*(?:kcal|calories?|cals?)\b/iu,
      (v) => {
        kcal = v;
      },
    );
    extract(
      /(?:~|about\s+)?(\d+(?:\.\d+)?)\s*(?:g(?:rams?)?\s*(?:of\s+)?protein|p\b)/iu,
      (v) => {
        protein = v;
      },
    );
    extract(
      /(?:~|about\s+)?(\d+(?:\.\d+)?)\s*(?:g(?:rams?)?\s*(?:of\s+)?carbs?|carbohydrates?|c\b)/iu,
      (v) => {
        carbs = v;
      },
    );
    extract(
      /(?:~|about\s+)?(\d+(?:\.\d+)?)\s*(?:g(?:rams?)?\s*(?:of\s+)?fat|f\b)/iu,
      (v) => {
        fat = v;
      },
    );
    extract(
      /(?:~|about\s+)?(\d+(?:\.\d+)?)\s*(?:g(?:rams?)?\s*(?:of\s+)?fiber)/iu,
      (v) => {
        fiber = v;
      },
    );

    // Leading quantity + unit (e.g., "150g greek yogurt", "1 1/2 cups oats", "2 tbsp peanut butter")
    let amount: MealFoodAmount | null = null;
    const qtyUnitMatch = working.match(
      /^(\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?)\s*([a-zA-Z]+)\b\s*(?:of\s+)?(.*)$/u,
    );
    if (qtyUnitMatch) {
      const value = parseNumberToken(qtyUnitMatch[1]!);
      const rawUnit = qtyUnitMatch[2]!;
      const rest = (qtyUnitMatch[3] ?? "").trim();
      if (value != null && KNOWN_UNITS.has(rawUnit.toLowerCase())) {
        const unit = normalizeUnit(rawUnit);
        if (unit === "egg" || unit === "eggs") {
          amount = { value, unit: "each" };
          working = rest ? `Eggs ${rest}` : "Eggs";
        } else {
          amount = { value, unit };
          working = rest || segment;
        }
      } else if (value != null && rest) {
        // Countable food like "2 bananas"
        amount = { value, unit: "each" };
        working = `${rawUnit} ${rest}`.trim();
      } else if (value != null) {
        amount = { value, unit: "each" };
        working = rawUnit;
      }
    }

    const name = working
      .replace(/^[-·:,]+|[-·:,]+$/g, "")
      .replace(/\s+/g, " ")
      .trim();

    const formattedName = name
      ? name.charAt(0).toUpperCase() + name.slice(1)
      : `Food item ${index + 1}`;

    return {
      id: `draft-${index}`,
      name: formattedName,
      amount,
      kcal,
      protein,
      carbs,
      fat,
      fiber,
      isEstimate: true,
      hasParsedMacros: Boolean(kcal || protein || carbs || fat || fiber),
    };
  });
}

// ── Both-budgets portion impact & balancing ──────────────────────────────────

export type BudgetDelta = {
  kcal: number | null;
  protein: number | null;
  carbs: number | null;
  fat: number | null;
};

export type MemberBudgetImpact = {
  eaterId: LedgerPartyShortcode;
  eaterName: string;
  before: DiaryPersonBudget;
  added: BudgetDelta;
  afterProjectedKcal: number | null;
  afterRemainingKcal: number | null;
  afterProjectedProtein: number | null;
  afterRemainingProtein: number | null;
  targetKcal: number | null;
  targetProtein: number | null;
};

export function deltaFromTotals(totals: NutritionTotals | null): BudgetDelta {
  if (!totals) {
    return { kcal: null, protein: null, carbs: null, fat: null };
  }
  return {
    kcal: estimateValue(totals.nutrition.kcal),
    protein: estimateValue(totals.nutrition.protein),
    carbs: estimateValue(totals.nutrition.carbs),
    fat: estimateValue(totals.nutrition.fat),
  };
}

export function computeBudgetImpact(
  before: DiaryPersonBudget,
  added: BudgetDelta,
): MemberBudgetImpact {
  const baseKcal = before.macros.kcal.projectedValue;
  const baseProtein = before.macros.protein.projectedValue;
  const afterProjectedKcal =
    baseKcal != null && added.kcal != null
      ? baseKcal + added.kcal
      : (baseKcal ?? added.kcal);
  const afterProjectedProtein =
    baseProtein != null && added.protein != null
      ? baseProtein + added.protein
      : (baseProtein ?? added.protein);
  const targetKcal = before.macros.kcal.target;
  const targetProtein = before.macros.protein.target;

  return {
    eaterId: before.eater.id,
    eaterName: before.eater.name,
    before,
    added,
    afterProjectedKcal,
    afterRemainingKcal:
      targetKcal != null && afterProjectedKcal != null
        ? targetKcal - afterProjectedKcal
        : null,
    afterProjectedProtein,
    afterRemainingProtein:
      targetProtein != null && afterProjectedProtein != null
        ? targetProtein - afterProjectedProtein
        : null,
    targetKcal,
    targetProtein,
  };
}

/**
 * Given a batch's total grams available to divide and two members' budgets
 * (excluding any existing portion of this same dish), suggest grams per person
 * proportional to each member's remaining calorie budget. Falls back to an
 * even split when neither has a positive remaining calorie budget.
 */
export function suggestBalancedPortionGrams(
  totalGrams: number,
  budgets: readonly DiaryPersonBudget[],
): ReadonlyMap<LedgerPartyShortcode, number> {
  const result = new Map<LedgerPartyShortcode, number>();
  if (totalGrams <= 0 || budgets.length === 0) return result;

  const weights = budgets.map((budget) => {
    const rem = budget.macros.kcal.projectedRemaining;
    if (rem != null && rem > 0) return rem;
    const target = budget.macros.kcal.target;
    if (target != null && target > 0) return target * 0.25;
    return 0;
  });

  const weightSum = weights.reduce((acc, w) => acc + w, 0);
  if (weightSum <= 0) {
    const even = Math.round(totalGrams / budgets.length);
    budgets.forEach((b, i) => {
      result.set(
        b.eater.id,
        i === budgets.length - 1
          ? Math.max(0, Math.round(totalGrams) - even * (budgets.length - 1))
          : even,
      );
    });
    return result;
  }

  let allocated = 0;
  budgets.forEach((budget, index) => {
    const share =
      index === budgets.length - 1
        ? Math.max(0, Math.round(totalGrams) - allocated)
        : Math.max(0, Math.round((totalGrams * weights[index]!) / weightSum));
    allocated += share;
    result.set(budget.eater.id, share);
  });
  return result;
}

/** Macro-implied calories (`4*P + 4*C + 9*F`) for quick-macro sanity hint. */
export function impliedMacroKcal(macros: {
  protein?: number | null;
  carbs?: number | null;
  fat?: number | null;
}): number | null {
  const p = macros.protein ?? 0;
  const c = macros.carbs ?? 0;
  const f = macros.fat ?? 0;
  if (p <= 0 && c <= 0 && f <= 0) return null;
  return Math.round(p * 4 + c * 4 + f * 9);
}
