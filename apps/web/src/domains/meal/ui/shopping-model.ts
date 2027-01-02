import type {
  IngredientAvailabilityStatus,
  StockRange,
} from "@cubby/schemas/availability";
import type { MealShortcode } from "@cubby/schemas/identifiers";
import type {
  ShoppingListContribution,
  ShoppingListDecisionNode,
  ShoppingListItem,
} from "@cubby/schemas/meal";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";

import {
  isAssumedTapWaterItem,
  shoppingMembership,
} from "~/lib/meal-shopping-rules";
import {
  applySubRecipeDecision,
  type RecipeLineDecisionPatch,
} from "~/lib/recipe-decisions";

export { isOptionalPurchase } from "~/lib/meal-shopping-rules";

export type ShoppingRow = {
  /** Stable per-ingredient key. */
  key: string;
  item: ShoppingListItem;
  need: number | null;
  /** Null when on-hand is unknown — see `shoppingListItem.shortfall`. */
  shortfall: number | null;
  status: IngredientAvailabilityStatus;
  isChecked: boolean;
};

/** The row's stable key: the ingredient, or one of its separate rows. */
export const shoppingItemKey = (
  item: Pick<ShoppingListItem, "key" | "ingredientId" | "name">,
): string => item.key ?? item.ingredientId ?? item.name;

const sumRanges = (ranges: readonly StockRange[]): StockRange => ({
  least: ranges.reduce((sum, range) => sum + range.least, 0),
  most: ranges.reduce((sum, range) => sum + range.most, 0),
});

const unmetAcross = (
  contributions: readonly ShoppingListContribution[],
): StockRange | null => {
  const unmet = contributions.flatMap((c) =>
    c.allocation ? [c.allocation.unmet] : [],
  );
  return unmet.length > 0 ? sumRanges(unmet) : null;
};

/** Show the selected meal's share of the plan. Earlier meals have already
 * taken their stock in the server's allocation. Never assign a whole plan's
 * checkout price to one of its meals. */
export function mealShoppingItems(
  items: ShoppingListItem[],
  mealId: MealShortcode,
): ShoppingListItem[] {
  return items.flatMap((item) => {
    const perMeal = item.perMeal.filter((c) => c.mealId === mealId);
    if (!perMeal.length) return [];
    if (perMeal.length === item.perMeal.length) return [item];
    const turns = perMeal.flatMap((c) => c.allocation ?? []);
    const opening = turns[0]?.opening;
    const unmet = unmetAcross(perMeal);
    const demand = sumRanges(turns.map((turn) => turn.demand));
    const partial = {
      ...item,
      perMeal,
      stock: undefined,
      estimatedCost: null,
      checkoutCost: null,
    };
    if (
      !opening ||
      !unmet ||
      perMeal.some((c) => !c.allocation && c.unallocatedReason !== "optional")
    ) {
      return [
        {
          ...partial,
          needValue: null,
          needUpperValue: null,
          haveValue: null,
          shortfall: null,
          shortfallUpper: null,
        },
      ];
    }
    const covered = unmet.least === 0;
    const scoped: ShoppingListItem = {
      ...partial,
      needValue: demand.least,
      needUpperValue: demand.most > demand.least ? demand.most : null,
      haveValue: opening.least === opening.most ? opening.least : null,
      shortfall: unmet.least,
      shortfallUpper: unmet.most > unmet.least ? unmet.most : null,
      covered,
      status: covered ? "ok" : opening.most > 0 ? "short" : "missing",
    };
    return [{ ...scoped, membership: shoppingMembership(scoped) }];
  });
}

export const isAssumedTapWater = (row: ShoppingRow): boolean =>
  row.item.membership !== "covered" && isAssumedTapWaterItem(row.item);

/** All line paths in `nodes` targeting the same sub-recipe on the same `mealRecipeId`. */
export const siblingSubRecipeLinePaths = (
  nodes: readonly ShoppingListDecisionNode[],
  node: Pick<
    ShoppingListDecisionNode,
    "mealRecipeId" | "subRecipeId" | "linePath"
  >,
): string[] => {
  if (node.subRecipeId == null) return [node.linePath];
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const candidate of nodes) {
    if (
      candidate.mealRecipeId === node.mealRecipeId &&
      candidate.subRecipeId === node.subRecipeId &&
      !seen.has(candidate.linePath)
    ) {
      seen.add(candidate.linePath);
      paths.push(candidate.linePath);
    }
  }
  return paths.length > 0 ? paths : [node.linePath];
};

/** True when `option` is the currently active selection on `node`. */
export const isDecisionNodeOptionActive = (
  node: Pick<
    ShoppingListDecisionNode,
    "excluded" | "activeOptionIndex" | "decisionSource"
  >,
  option: Pick<
    ShoppingListDecisionNode["options"][number],
    "optionIndex" | "isRecipeDefault"
  >,
): boolean => {
  if (node.excluded) return false;
  if (option.optionIndex !== null) {
    return node.activeOptionIndex === option.optionIndex;
  }
  return (
    option.isRecipeDefault &&
    node.activeOptionIndex === null &&
    node.decisionSource === "recipe_default"
  );
};

/** The currently active option on `node`, or `null` when excluded / ad-hoc substituted. */
export const activeDecisionNodeOption = (
  node: Pick<
    ShoppingListDecisionNode,
    "excluded" | "activeOptionIndex" | "decisionSource" | "options"
  >,
): ShoppingListDecisionNode["options"][number] | null =>
  node.options.find((option) => isDecisionNodeOptionActive(node, option)) ??
  null;

/** Compute updated `RecipeDecisions` after picking an option chip on a decision node. */
export const buildDecisionUpdateForOption = (
  node: ShoppingListDecisionNode,
  optionIndex: number | null,
  siblingPaths: readonly string[],
  scope: "all" | "single",
): RecipeDecisions => {
  const selectedOption =
    optionIndex === null
      ? node.options.find(
          (option) => option.optionIndex === null && option.isRecipeDefault,
        )
      : node.options.find((option) => option.optionIndex === optionIndex);
  const hasRecipeDefault = node.options.some(
    (option) => option.isRecipeDefault,
  );
  const nextOptionIndex = selectedOption?.isRecipeDefault
    ? undefined
    : optionIndex === 0
      ? hasRecipeDefault
        ? 0
        : undefined
      : (optionIndex ?? undefined);
  const patch: RecipeLineDecisionPatch = {
    optionIndex: nextOptionIndex,
    substituteIngredientId: undefined,
    ...(selectedOption?.kind === "ingredient"
      ? { subRecipeMode: undefined }
      : {}),
  };
  return applySubRecipeDecision(
    node.currentDecisions,
    siblingPaths,
    node.linePath,
    patch,
    scope,
  );
};

/** Compute updated `RecipeDecisions` after toggling sub-recipe `"Already made"` (`on_hand`). */
export const buildDecisionUpdateForSubRecipeOnHand = (
  node: ShoppingListDecisionNode,
  onHand: boolean,
  siblingPaths: readonly string[],
  scope: "all" | "single",
): RecipeDecisions => {
  const hasRecipeDefault = node.options.some(
    (option) => option.isRecipeDefault,
  );
  const recipeOption = node.options.find(
    (option) =>
      option.kind === "recipe" &&
      (node.subRecipeId == null || option.targetId === node.subRecipeId),
  );
  if (!onHand) {
    return applySubRecipeDecision(
      node.currentDecisions,
      siblingPaths,
      node.linePath,
      {
        subRecipeMode: "expand",
        ...(hasRecipeDefault && recipeOption?.optionIndex === 0
          ? { optionIndex: 0 }
          : {}),
      },
      scope,
    );
  }
  const patch: RecipeLineDecisionPatch = {
    subRecipeMode: "on_hand",
    optionIndex:
      recipeOption &&
      recipeOption.optionIndex !== null &&
      (recipeOption.optionIndex > 0 || hasRecipeDefault)
        ? recipeOption.optionIndex
        : undefined,
  };
  return applySubRecipeDecision(
    node.currentDecisions,
    siblingPaths,
    node.linePath,
    patch,
    scope,
  );
};

/** Compute updated `RecipeDecisions` after toggling an optional line's exclusion. */
export const buildDecisionUpdateForExcluded = (
  node: ShoppingListDecisionNode,
  excluded: boolean,
): RecipeDecisions =>
  applySubRecipeDecision(
    node.currentDecisions,
    [node.linePath],
    node.linePath,
    { excluded: excluded === node.optional ? undefined : excluded },
    "single",
  );
