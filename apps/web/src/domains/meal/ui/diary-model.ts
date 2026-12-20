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
  mealTypeRank,
  type MealType,
} from "@cubby/schemas/meal-classification";
import type {
  MealEntryEvidenceInput,
  MealEntryEvidenceOut,
} from "@cubby/schemas/meal-fields";
import {
  hasKnownEstimate,
  type MeasureEstimate,
  type NutritionTotals,
} from "@cubby/schemas/nutrition";

import type { ListRowOf } from "~/entity/display/list-renderer-types";
import {
  aggregateEstimates,
  aggregateTotals,
  scaleEstimate,
} from "~/lib/nutrition-estimates";

import {
  alternativeCoverage,
  assessMealGoal,
  EMPTY_INTAKE,
  hasMissingAlternatives,
  supportedNutritionPoint,
  type GoalAssessment,
} from "./meal-measurement";

export type DiaryFoodStatus = "logged" | "assumed" | "planned" | "skipped";

export type DiaryMacroKey = "kcal" | "protein" | "carbs" | "fat" | "fiber";

const DIARY_MACRO_META = [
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
  source: "program";
};

export function resolveFoodStatus(
  food: Pick<MealNutritionFood, "intakeState">,
): DiaryFoodStatus {
  return food.intakeState === "assumed_eaten" ? "assumed" : food.intakeState;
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
  target: number | null;
  actualGoal: GoalAssessment | null;
  projectedGoal: GoalAssessment | null;
  actualEvidence: IntakeEvidence;
  projectedEvidence: IntakeEvidence;
};

type DiaryDayCompleteness =
  | "empty"
  | "planned_only"
  | "in_progress"
  | "partial_nutrients"
  | "complete";

export type DiaryPersonBudget = {
  eater: MealNutritionPerson["eater"];
  actualFoods: readonly MealNutritionFood[];
  projectedFoods: readonly MealNutritionFood[];
  targets: DiaryTargets | undefined;
  macros: Record<DiaryMacroKey, DiaryMacroBudgetRow>;
  cost: { actual: MeasureEstimate; projected: MeasureEstimate };
  counts: Record<DiaryFoodStatus, number>;
  hasEstimates: boolean;
  completeness: DiaryDayCompleteness;
  targetSource: "program" | null;
};

type IntakeEvidence = {
  fullySupported: boolean;
  supportedLower: number | null;
  incompleteAlternatives: boolean;
  rough: boolean;
};

function intakeEvidence(
  entries: readonly {
    estimate: MeasureEstimate;
    rough: boolean;
    stale?: boolean;
  }[],
): IntakeEvidence {
  let supportedLower: number | null = entries.length === 0 ? 0 : null;
  let incompleteAlternatives = false;
  let rough = false;
  let fullySupported = true;
  for (const entry of entries) {
    const { estimate } = entry;
    const incomplete = hasMissingAlternatives(estimate);
    const supplemented =
      hasKnownEstimate(estimate) &&
      !!estimate.coverage.supplementFdcIds?.length;
    incompleteAlternatives ||= incomplete;
    rough ||= entry.rough;
    if (
      hasKnownEstimate(estimate) &&
      !entry.rough &&
      !entry.stale &&
      !supplemented &&
      !incomplete
    ) {
      supportedLower = (supportedLower ?? 0) + estimate.lower;
    }
    fullySupported &&=
      !entry.rough &&
      !entry.stale &&
      !supplemented &&
      !incomplete &&
      (estimate.status === "complete" ||
        (estimate.status === "unavailable" &&
          estimate.reason === "not_applicable"));
  }
  return { fullySupported, supportedLower, incompleteAlternatives, rough };
}

export function computeDiaryPersonBudget(
  person: { foods: readonly MealNutritionFood[] } | null,
  eater: MealNutritionPerson["eater"],
  targets: DiaryTargets | undefined,
  exclude?: (food: MealNutritionFood) => boolean,
): DiaryPersonBudget {
  const counts: Record<DiaryFoodStatus, number> = {
    logged: 0,
    assumed: 0,
    planned: 0,
    skipped: 0,
  };
  const actualFoods: MealNutritionFood[] = [];
  const projectedFoods: MealNutritionFood[] = [];
  let hasEstimates = false;
  let missingNutrientFoods = 0;

  for (const food of person?.foods ?? []) {
    if (exclude?.(food)) continue;
    const status = resolveFoodStatus(food);
    counts[status] += 1;
    if (status === "skipped") continue;
    if (food.isEstimate) hasEstimates = true;
    const kcal = food.totals.nutrition.kcal;
    if (!hasKnownEstimate(kcal) || kcal.status === "partial") {
      missingNutrientFoods += 1;
    }
    if (statusCountsAsActual(status)) {
      actualFoods.push(food);
    }
    if (statusCountsAsProjected(status)) {
      projectedFoods.push(food);
    }
  }

  const actualTotals = aggregateTotals(actualFoods.map((food) => food.totals));
  const projectedTotals = aggregateTotals(
    projectedFoods.map((food) => food.totals),
  );
  const actualCount = actualFoods.length;
  const projectedCount = projectedFoods.length;

  const macros = {} as Record<DiaryMacroKey, DiaryMacroBudgetRow>;
  for (const meta of DIARY_MACRO_META) {
    const key = meta.key;
    const actual =
      actualCount === 0 ? EMPTY_INTAKE : actualTotals.nutrition[key];
    const projected =
      projectedCount === 0 ? EMPTY_INTAKE : projectedTotals.nutrition[key];
    const evidenceFor = (foods: readonly MealNutritionFood[]) =>
      intakeEvidence(
        foods.map((food) => ({
          estimate: food.totals.nutrition[key],
          rough: food.isEstimate,
          stale: food.totals.stale,
        })),
      );
    const actualEvidence = evidenceFor(actualFoods);
    const projectedEvidence = evidenceFor(projectedFoods);
    const target = targets?.[key] ?? null;
    macros[key] = {
      ...meta,
      actual,
      projected,
      target,
      actualGoal:
        target == null ? null : assessMealGoal(actual, target, actualEvidence),
      projectedGoal:
        target == null
          ? null
          : assessMealGoal(projected, target, projectedEvidence),
      actualEvidence,
      projectedEvidence,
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
    actualFoods,
    projectedFoods,
    targets,
    macros,
    cost: {
      actual: actualCount === 0 ? EMPTY_INTAKE : actualTotals.cost,
      projected: projectedCount === 0 ? EMPTY_INTAKE : projectedTotals.cost,
    },
    counts,
    hasEstimates,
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

/** A meal's title with its slot, for choosing between one day's meals. */
export function mealChoiceLabel(meal: {
  displayName: string;
  fields: { mealType: MealTypeFieldEnvelope };
}): string {
  const mealType = fieldValueOf(meal.fields.mealType);
  const slot = mealType ? MEAL_TYPE_LABELS[mealType] : null;
  return slot && slot !== meal.displayName
    ? `${meal.displayName} · ${slot}`
    : meal.displayName;
}

/**
 * The diary's own heading: an unnamed meal stays headed by its slot there,
 * because its dishes are listed directly beneath.
 */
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
      evidence?: MealEntryEvidenceOut | null;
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
      evidence?: MealEntryEvidenceOut | null;
      isEstimate: boolean;
      count: number;
      lastDate: string;
      eaterIds: LedgerPartyShortcode[];
    }
  | {
      key: string;
      sourceKind: "manual";
      fdcId?: number;
      portionDescription?: string;
      evidence?: MealEntryEvidenceOut | null;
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
          evidence: entry.evidence,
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
          evidence: entry.evidence,
          isEstimate: entry.isEstimate,
          count: 1,
          lastDate: m.date,
          eaterIds: [entry.ledgerPartyId],
        };
      } else if (entry.sourceKind === "manual" && entry.nutrients) {
        const normalized = entry.name.trim().toLowerCase();
        if (!normalized) continue;
        key = entry.usda ? `usda:${entry.usda.fdcId}` : `manual:${normalized}`;
        candidate = {
          key,
          sourceKind: "manual",
          ...(entry.usda
            ? {
                fdcId: entry.usda.fdcId,
                portionDescription: entry.evidence?.serving?.unit,
              }
            : {}),
          evidence: entry.evidence,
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
          byKey.set(key, {
            ...candidate,
            count: existing.count,
            lastDate: existing.lastDate,
            eaterIds: existing.eaterIds,
          });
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

export function repeatFoodEvidence(
  evidence: MealEntryEvidenceOut | null | undefined,
  sameAmount: boolean,
): MealEntryEvidenceInput | undefined {
  if (!evidence) return undefined;
  const {
    usda,
    localTime: _time,
    grams,
    nutrients,
    serving,
    ...identity
  } = evidence;
  const facts = {
    ...identity,
    ...(usda ? { fdcId: usda.fdcId } : {}),
    ...(sameAmount ? { grams, nutrients, serving } : {}),
  };
  return Object.values(facts).some((value) => value !== undefined)
    ? facts
    : undefined;
}

export function scaleFoodNutrients(
  nutrients: MealFoodNutrients,
  scale: number,
): MealFoodNutrients {
  if (scale === 1) return nutrients;
  return Object.fromEntries(
    Object.entries(nutrients).map(([key, value]) => [key, value * scale]),
  );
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
  kcal: MeasureEstimate;
  protein: MeasureEstimate;
  rough?: boolean;
  stale?: boolean;
};

export function pointDelta(
  kcal: number | null,
  protein: number | null,
  rough?: boolean,
): BudgetDelta {
  const estimate = (value: number | null): MeasureEstimate =>
    value == null
      ? { status: "unavailable", reason: "no_data" }
      : {
          status: "complete",
          lower: value,
          upper: null,
          coverage: { covered: 1, total: 1 },
        };
  return { kcal: estimate(kcal), protein: estimate(protein), rough };
}

export function deltaFromTotals(
  totals: NutritionTotals,
  rough?: boolean,
): BudgetDelta {
  return {
    kcal: totals.nutrition.kcal,
    protein: totals.nutrition.protein,
    rough,
    stale: totals.stale,
  };
}

export function computeBudgetImpact(
  before: DiaryPersonBudget,
  added: BudgetDelta | null,
  scale = 1,
) {
  const after = (key: "kcal" | "protein") => {
    const row = before.macros[key];
    if (!added || scale === 0) {
      return {
        estimate: row.projected,
        evidence: row.projectedEvidence,
        goal: row.projectedGoal,
      };
    }
    const entries = before.projectedFoods.map((food) => ({
      estimate: food.totals.nutrition[key],
      rough: food.isEstimate,
      stale: food.totals.stale,
    }));
    const source = added[key];
    const scaled = scale === 1 ? source : scaleEstimate(source, scale);
    const originalCoverage = alternativeCoverage(source);
    const estimate =
      scale !== 1 && hasKnownEstimate(scaled) && originalCoverage
        ? {
            ...scaled,
            coverage: {
              ...originalCoverage,
              mean:
                originalCoverage.mean == null
                  ? undefined
                  : originalCoverage.mean * scale,
            },
          }
        : scaled;
    entries.push({ estimate, rough: added.rough ?? false, stale: added.stale });
    const projected = aggregateEstimates(
      entries.map((entry) => entry.estimate),
    );
    const evidence = intakeEvidence(entries);
    return {
      estimate: projected,
      evidence,
      goal:
        row.target == null
          ? null
          : assessMealGoal(projected, row.target, evidence),
    };
  };
  return { kcal: after("kcal"), protein: after("protein") };
}

/** Divide available grams in proportion to supported calorie headroom. */
export function suggestBalancedPortionGrams(
  totalGrams: number,
  budgets: readonly DiaryPersonBudget[],
): ReadonlyMap<LedgerPartyShortcode, number> {
  const result = new Map<LedgerPartyShortcode, number>();
  const grams = Math.round(totalGrams);
  if (grams <= 0 || budgets.length === 0) return result;

  const weights = budgets.map(({ macros: { kcal } }) => {
    const intake = supportedNutritionPoint(kcal.projected);
    return kcal.target != null &&
      intake != null &&
      kcal.projectedEvidence.fullySupported
      ? Math.max(0, kcal.target - intake)
      : null;
  });
  if (weights.some((weight) => weight == null)) return result;
  const weightSum = weights.reduce<number>(
    (sum, weight) => sum + (weight ?? 0),
    0,
  );
  if (weightSum <= 0) return result;

  let cumulative = 0;
  let allocated = 0;
  budgets.forEach((budget, index) => {
    cumulative += weights[index] ?? 0;
    const next = Math.round((grams * cumulative) / weightSum);
    result.set(budget.eater.id, next - allocated);
    allocated = next;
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
