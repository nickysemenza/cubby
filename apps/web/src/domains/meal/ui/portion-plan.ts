import type {
  WPortionBounds,
  WPortionIntent,
  WPortionPlan,
  WPortionPlanInput,
} from "@cubby/recipebridge";
import type {
  LedgerPartyShortcode,
  MealShortcode,
} from "@cubby/schemas/identifiers";
import type { MealRecipePreparationOut } from "@cubby/schemas/meal";

import { wasm } from "~/lib/wasm";

import type { DiaryPersonBudget } from "./diary-model";
import { supportedNutritionBounds } from "./meal-measurement";

export type PortionSupply = {
  unit: "g" | "serving";
  batch: WPortionBounds | undefined;
  /** Other portions plus food shared with guests. Absent when one has no amount or share. */
  committed: WPortionBounds | undefined;
  /** Portions entered as part of the batch, which grow and shrink with a ranged yield. */
  committed_share: WPortionBounds | undefined;
};

export type PortionRequest = Omit<WPortionPlanInput, "intent" | "entered"> &
  PortionSupply;

const bounds = (lower: number, upper?: number | null): WPortionBounds => ({
  lower,
  upper: upper ?? undefined,
});

/** What one batch holds and what the portions being edited cannot take. */
export function portionSupply(
  preparation: MealRecipePreparationOut,
  editing: {
    targetMealId: MealShortcode | undefined;
    eaterIds: ReadonlySet<LedgerPartyShortcode>;
    sharedGrams: number;
  },
): PortionSupply {
  const { yieldBasis, recipeServings, recipeServingsUpper, scale } =
    preparation;
  const unit = yieldBasis.kind === "missing" ? "serving" : "g";
  const batch =
    yieldBasis.kind !== "missing"
      ? bounds(yieldBasis.lowerGrams, yieldBasis.upperGrams)
      : recipeServings == null
        ? undefined
        : bounds(
            recipeServings * scale,
            recipeServingsUpper == null ? null : recipeServingsUpper * scale,
          );

  let lower = editing.sharedGrams;
  let upper = editing.sharedGrams;
  let shareLower = 0;
  let shareUpper = 0;
  // Guests' food is weighed, so it has no place in a batch counted in servings.
  let known =
    Number.isFinite(editing.sharedGrams) &&
    (unit === "g" || editing.sharedGrams === 0);
  for (const portion of preparation.portions) {
    if (portion.intakeState === "skipped") continue;
    if (
      portion.targetMeal.id === editing.targetMealId &&
      editing.eaterIds.has(portion.eater.id)
    )
      continue;
    const { amount, batchShare } = portion;
    const weight =
      unit === "g" && portion.weight.status === "complete"
        ? portion.weight
        : null;
    const isExactWeight =
      weight != null && (weight.upper ?? weight.lower) === weight.lower;
    if (unit === "serving" && amount.unit === "serving") {
      lower += amount.value;
      upper += amount.value;
    } else if (!isExactWeight && batchShare.status === "complete") {
      // A ranged weight comes from the batch's own range, so keep the share.
      shareLower += batchShare.lower;
      shareUpper += batchShare.upper ?? batchShare.lower;
    } else if (weight) {
      lower += weight.lower;
      upper += weight.upper ?? weight.lower;
    } else {
      known = false;
    }
  }
  return {
    unit,
    batch,
    committed: known ? bounds(lower, upper) : undefined,
    committed_share:
      shareUpper > 0 ? bounds(shareLower, shareUpper) : undefined,
  };
}

/**
 * Everything a plan reads, for every intent. `budgets` must leave out the
 * portions being replaced, or they would count against themselves.
 */
export const portionRequest = (
  preparation: Pick<MealRecipePreparationOut, "totals">,
  supply: PortionSupply,
  budgets: readonly DiaryPersonBudget[],
): PortionRequest => {
  const { nutrition, stale } = preparation.totals;
  const kcal = stale ? null : supportedNutritionBounds(nutrition.kcal);
  return {
    ...supply,
    batch_kcal: kcal ? bounds(kcal.lower, kcal.upper) : undefined,
    diners: budgets.map(({ macros }) => ({
      remaining_kcal: macros.kcal.projectedGoal?.headroom?.lower ?? undefined,
      share: 1,
    })),
  };
};

/** Computed by recipebridge, so the native sheet gives the same answer. */
export const planPortions = (
  request: PortionRequest,
  intent: WPortionIntent,
  entered = 0,
): WPortionPlan =>
  wasm.plan_portions({
    ...request,
    intent,
    entered: entered > 0 ? entered : undefined,
  });

/** What stays in the batch once `assigned` is served, or nothing when unknown. */
export const portionLeftover = (
  { batch, committed, committed_share }: PortionSupply,
  assigned: number,
) => wasm.portion_leftover(batch, committed, committed_share, assigned);

/** Editable text for each diner; a zero portion reads as not eating. */
export const portionDrafts = (
  plan: Extract<WPortionPlan, { status: "planned" }>,
  budgets: readonly DiaryPersonBudget[],
): Record<string, string> =>
  Object.fromEntries(
    budgets.map(({ eater }, index) => {
      const amount = plan.amounts[index] ?? 0;
      return [eater.id, amount > 0 ? String(amount) : ""];
    }),
  );
