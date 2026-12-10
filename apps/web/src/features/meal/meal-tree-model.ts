import type {
  IngredientAvailabilityStatus,
  SubRecipeBlockReason,
} from "@cubby/schemas/availability";
import type {
  IngredientShortcode,
  MealRecipeId,
  MealShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type {
  MealRecipeOut,
  ShoppingListContribution,
  ShoppingListDecisionNode,
  ShoppingListItem,
  ShoppingListOut,
  UnexpandedSubRecipe,
} from "@cubby/schemas/meal";
import type { NutritionTotals } from "@cubby/schemas/nutrition";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";

import { formatAmount, haveText, shortText } from "./meal-format";
import type { ShoppingRow } from "./shopping-model";

export type MealTreeRow =
  | {
      id: string;
      kind: "meal";
      mealId: MealShortcode;
      name: string;
      date: string;
      recipeCount: number;
      buyCount: number;
      ingredientCount: number;
      subRows: MealTreeRow[];
    }
  | {
      id: string;
      kind: "recipe";
      mealRecipeId: MealRecipeId;
      mealId: MealShortcode;
      recipeId: RecipeShortcode;
      name: string;
      ordinal: number | null;
      scale: number;
      scaledTotals?: NutritionTotals;
      decisions?: RecipeDecisions;
      ingredientCount: number;
      buyCount: number;
      subRows: MealTreeRow[];
    }
  | {
      id: string;
      kind: "subrecipe";
      mealRecipeId: MealRecipeId;
      recipeId: RecipeShortcode;
      name: string;
      decisionNode?: ShoppingListDecisionNode;
      allMealRecipeNodes: readonly ShoppingListDecisionNode[];
      isOnHand: boolean;
      isExcluded: boolean;
      unexpandedReason?: SubRecipeBlockReason;
      amountLabel: string | null;
      ingredientCount: number;
      buyCount: number;
      subRows: MealTreeRow[];
    }
  | {
      id: string;
      kind: "decision";
      mealRecipeId: MealRecipeId;
      node: ShoppingListDecisionNode;
      allMealRecipeNodes: readonly ShoppingListDecisionNode[];
      amountLabel: string | null;
      subRows: MealTreeRow[];
    }
  | {
      id: string;
      kind: "ingredient";
      ingredientId: IngredientShortcode | null;
      name: string;
      basisUnit: string | null;
      contributionAmount: string;
      haveLabel: string;
      shortLabel: string;
      status: IngredientAvailabilityStatus;
      membership: "buy" | "usuallyOnHand" | "covered";
      shortfall: number | null;
      estimatedCost: number | null;
      shoppingKey: string;
      isChecked: boolean;
      subRows: MealTreeRow[];
    };

type SubRecipeBranch = {
  row: Extract<MealTreeRow, { kind: "subrecipe" }>;
  childrenBySubId: Map<string, SubRecipeBranch>;
};

const viaKeyOf = (via: readonly { recipeId: string }[]): string =>
  via.map((v) => v.recipeId).join("/");

const formatContributionAmount = (
  item: ShoppingListItem,
  contribution: ShoppingListContribution,
): string => {
  if (contribution.needValue != null) {
    return formatAmount(contribution.needValue, item.basisUnit);
  }
  if (contribution.amount != null) {
    return formatAmount(contribution.amount.value, contribution.amount.unit);
  }
  return "—";
};

const decisionAmountLabel = (node: ShoppingListDecisionNode): string | null => {
  const active =
    node.options.find((opt) => opt.optionIndex === node.activeOptionIndex) ??
    node.options[0];
  if (!active?.amount) return null;
  return formatAmount(active.amount.value, active.amount.unit);
};

const recipeOrdinal = (
  recipes: readonly { recipeId: string }[],
  recipeId: string,
  index: number,
): number | null => {
  const matches = recipes.filter((r) => r.recipeId === recipeId);
  if (matches.length < 2) return null;
  return (
    recipes.slice(0, index).filter((r) => r.recipeId === recipeId).length + 1
  );
};

function rollupBranch(branch: MealTreeRow): {
  ingredientCount: number;
  buyCount: number;
} {
  if (branch.kind === "ingredient") {
    return {
      ingredientCount: 1,
      buyCount:
        branch.membership === "buy" && (branch.shortfall ?? 0) > 0 ? 1 : 0,
    };
  }
  let ingredientCount = 0;
  let buyCount = 0;
  for (const child of branch.subRows) {
    const counts = rollupBranch(child);
    ingredientCount += counts.ingredientCount;
    buyCount += counts.buyCount;
  }
  if (
    branch.kind === "meal" ||
    branch.kind === "recipe" ||
    branch.kind === "subrecipe"
  ) {
    branch.ingredientCount = ingredientCount;
    branch.buyCount = buyCount;
  }
  return { ingredientCount, buyCount };
}

function populateRecipeSubRows({
  mealRecipeId,
  items,
  decisionNodes,
  unexpanded,
  checked,
}: {
  mealRecipeId: MealRecipeId;
  items: readonly ShoppingListItem[];
  decisionNodes: readonly ShoppingListDecisionNode[];
  unexpanded: readonly UnexpandedSubRecipe[];
  checked: ReadonlySet<string>;
}): MealTreeRow[] {
  const rootSubRows: MealTreeRow[] = [];
  const rootBranches = new Map<string, SubRecipeBranch>();

  // Index decision nodes by parent via path + target subRecipeId so we can bind
  // them onto their exact branch in the tree.
  const subRecipeDecisionByKey = new Map<string, ShoppingListDecisionNode>();
  const matchedDecisionLinePaths = new Set<string>();
  for (const node of decisionNodes) {
    if (node.subRecipeId) {
      const parentKey = viaKeyOf(node.via);
      const key = `${parentKey}|${node.subRecipeId}`;
      if (!subRecipeDecisionByKey.has(key)) {
        subRecipeDecisionByKey.set(key, node);
      }
    }
  }

  const ensureViaBranch = (
    via: readonly { recipeId: RecipeShortcode; name: string }[],
  ): SubRecipeBranch | null => {
    let parentList = rootSubRows;
    let parentMap = rootBranches;
    let branch: SubRecipeBranch | null = null;
    const prefixIds: string[] = [];

    for (const step of via) {
      const parentKey = prefixIds.join("/");
      const decisionKey = `${parentKey}|${step.recipeId}`;
      const matchedDecision = subRecipeDecisionByKey.get(decisionKey);
      if (matchedDecision)
        matchedDecisionLinePaths.add(matchedDecision.linePath);

      prefixIds.push(step.recipeId);
      const branchId = `sub:${mealRecipeId}:${prefixIds.join("/")}`;
      let existing = parentMap.get(step.recipeId);
      if (!existing) {
        const subRow: Extract<MealTreeRow, { kind: "subrecipe" }> = {
          id: branchId,
          kind: "subrecipe",
          mealRecipeId,
          recipeId: step.recipeId,
          name: step.name,
          decisionNode: matchedDecision,
          allMealRecipeNodes: decisionNodes,
          isOnHand: matchedDecision?.subRecipeMode === "on_hand",
          isExcluded: matchedDecision?.excluded ?? false,
          amountLabel: matchedDecision
            ? decisionAmountLabel(matchedDecision)
            : null,
          ingredientCount: 0,
          buyCount: 0,
          subRows: [],
        };
        existing = { row: subRow, childrenBySubId: new Map() };
        parentMap.set(step.recipeId, existing);
        parentList.push(subRow);
      }
      branch = existing;
      parentList = existing.row.subRows;
      parentMap = existing.childrenBySubId;
    }
    return branch;
  };

  // 1. Place all expanded ingredient contributions into the tree under their
  //    exact `via` sub-recipe chain.
  let leafIndex = 0;
  for (const item of items) {
    const shoppingKey = item.ingredientId ?? item.name;
    const syntheticRow: ShoppingRow = {
      key: shoppingKey,
      item,
      need: item.needValue,
      shortfall: item.shortfall,
      status: item.status,
      isChecked: item.membership === "buy" && checked.has(shoppingKey),
    };
    const haveLabel = haveText(syntheticRow);
    const shortLabel = shortText(syntheticRow);

    for (const contribution of item.perMeal) {
      if (contribution.mealRecipeId !== mealRecipeId) continue;
      const leaf: Extract<MealTreeRow, { kind: "ingredient" }> = {
        id: `ing:${mealRecipeId}:${shoppingKey}:${contribution.lineIndex}:${leafIndex++}`,
        kind: "ingredient",
        ingredientId: item.ingredientId,
        name: item.name,
        basisUnit: item.basisUnit,
        contributionAmount: formatContributionAmount(item, contribution),
        haveLabel,
        shortLabel,
        status: item.status,
        membership: item.membership,
        shortfall: item.shortfall,
        estimatedCost: item.estimatedCost,
        shoppingKey,
        isChecked: syntheticRow.isChecked,
        subRows: [],
      };
      if (contribution.via.length === 0) {
        rootSubRows.push(leaf);
      } else {
        const parent = ensureViaBranch(contribution.via);
        parent?.row.subRows.push(leaf);
      }
    }
  }

  // 2. Place unexpanded sub-recipes (missing yield, cycle, etc.) so omissions
  //    are localized right inside the tree.
  for (const gap of unexpanded) {
    const parent = gap.via.length > 0 ? ensureViaBranch(gap.via) : null;
    const targetList = parent ? parent.row.subRows : rootSubRows;
    const parentMap = parent ? parent.childrenBySubId : rootBranches;
    if (!parentMap.has(gap.recipeId)) {
      const subRow: Extract<MealTreeRow, { kind: "subrecipe" }> = {
        id: `unexpanded:${mealRecipeId}:${viaKeyOf(gap.via)}/${gap.recipeId}`,
        kind: "subrecipe",
        mealRecipeId,
        recipeId: gap.recipeId,
        name: gap.name,
        allMealRecipeNodes: decisionNodes,
        isOnHand: false,
        isExcluded: false,
        unexpandedReason: gap.reason,
        amountLabel: gap.amount
          ? formatAmount(gap.amount.value, gap.amount.unit)
          : null,
        ingredientCount: 0,
        buyCount: 0,
        subRows: [],
      };
      parentMap.set(gap.recipeId, { row: subRow, childrenBySubId: new Map() });
      targetList.push(subRow);
    }
  }

  // 3. Place any decision nodes that were pruned (marked "Already made",
  //    excluded, or switched to a store-bought ingredient option) or pure
  //    choice/optional lines so users can always inspect and toggle them inline.
  for (const node of decisionNodes) {
    if (matchedDecisionLinePaths.has(node.linePath)) continue;
    const parent = node.via.length > 0 ? ensureViaBranch(node.via) : null;
    const targetList = parent ? parent.row.subRows : rootSubRows;

    if (node.subRecipeId && node.options.length <= 1) {
      targetList.unshift({
        id: `decision-sub:${mealRecipeId}:${node.linePath}`,
        kind: "subrecipe",
        mealRecipeId,
        recipeId: node.subRecipeId,
        name: node.name,
        decisionNode: node,
        allMealRecipeNodes: decisionNodes,
        isOnHand: node.subRecipeMode === "on_hand",
        isExcluded: node.excluded,
        amountLabel: decisionAmountLabel(node),
        ingredientCount: 0,
        buyCount: 0,
        subRows: [],
      });
    } else {
      targetList.unshift({
        id: `decision:${mealRecipeId}:${node.linePath}`,
        kind: "decision",
        mealRecipeId,
        node,
        allMealRecipeNodes: decisionNodes,
        amountLabel: decisionAmountLabel(node),
        subRows: [],
      });
    }
  }

  // Sort each level cleanly: sub-recipes & decisions first, then buy
  // ingredients, then covered/usually-on-hand ingredients alphabetically.
  const sortRows = (rows: MealTreeRow[]) => {
    const rank = (row: MealTreeRow) => {
      if (row.kind === "subrecipe") return 0;
      if (row.kind === "decision") return 1;
      if (row.kind === "ingredient") {
        if (row.membership === "buy" && (row.shortfall ?? 0) > 0) return 2;
        if (row.membership === "buy") return 3;
        if (row.membership === "covered") return 4;
        return 5;
      }
      return 6;
    };
    rows.sort((a, b) => {
      const diff = rank(a) - rank(b);
      if (diff !== 0) return diff;
      const aName = a.kind === "decision" ? a.node.name : a.name;
      const bName = b.kind === "decision" ? b.node.name : b.name;
      return aName.localeCompare(bName);
    });
    for (const row of rows) {
      if (row.subRows.length > 0) sortRows(row.subRows);
    }
  };
  sortRows(rootSubRows);

  return rootSubRows;
}

/**
 * Build the recursive `Recipe -> Sub-recipe -> Ingredient` tree for a single
 * meal detail dossier (`MEL-*`), enriched with shopping-list availability and
 * interactive decision nodes.
 */
export function buildMealDetailTree({
  mealId,
  recipes,
  shopping,
  checked = new Set(),
}: {
  mealId: MealShortcode;
  recipes: readonly MealRecipeOut[];
  shopping?: ShoppingListOut;
  checked?: ReadonlySet<string>;
}): MealTreeRow[] {
  const items = shopping?.items ?? [];
  const allDecisions = (shopping?.decisionNodes ?? []).filter(
    (node) => node.mealId === mealId,
  );
  const allUnexpanded = (shopping?.unexpanded ?? []).filter(
    (gap) => gap.mealId === mealId,
  );

  return recipes.map((mr, index) => {
    const decisionNodes = allDecisions.filter(
      (node) => node.mealRecipeId === mr.id,
    );
    const unexpanded = allUnexpanded.filter(
      (gap) => gap.parentRecipeId === mr.recipeId,
    );
    const subRows = populateRecipeSubRows({
      mealRecipeId: mr.id,
      items,
      decisionNodes,
      unexpanded,
      checked,
    });
    const row: Extract<MealTreeRow, { kind: "recipe" }> = {
      id: `recipe:${mr.id}`,
      kind: "recipe",
      mealRecipeId: mr.id,
      mealId,
      recipeId: mr.recipeId,
      name: mr.recipe.name,
      ordinal: recipeOrdinal(recipes, mr.recipeId, index),
      scale: mr.scale,
      scaledTotals: mr.scaledTotals,
      decisions: mr.decisions,
      ingredientCount: 0,
      buyCount: 0,
      subRows,
    };
    rollupBranch(row);
    return row;
  });
}

/**
 * Build the recursive `Meal -> Recipe -> Sub-recipe -> Ingredient` tree for
 * the Shopping List "By meal" view.
 */
export function buildShoppingByMealTree({
  data,
  excluded,
  checked,
}: {
  data: ShoppingListOut;
  excluded: ReadonlySet<string>;
  checked: ReadonlySet<string>;
}): MealTreeRow[] {
  const meals = data.meals.filter((m) => !excluded.has(m.id));
  const items = data.items;

  // Discover all planned `(mealId, mealRecipeId)` occurrences from items and
  // decision nodes so even fully-on-hand recipes still show up under their meal.
  const recipesByMeal = new Map<
    MealShortcode,
    Map<
      MealRecipeId,
      {
        mealRecipeId: MealRecipeId;
        recipeId: RecipeShortcode;
        recipeName: string;
        scale: number;
      }
    >
  >();

  const registerRecipe = (
    mealId: MealShortcode,
    mealRecipeId: MealRecipeId,
    recipeId: RecipeShortcode,
    recipeName: string,
    scale: number,
  ) => {
    if (excluded.has(mealId)) return;
    let map = recipesByMeal.get(mealId);
    if (!map) {
      map = new Map();
      recipesByMeal.set(mealId, map);
    }
    if (!map.has(mealRecipeId)) {
      map.set(mealRecipeId, { mealRecipeId, recipeId, recipeName, scale });
    }
  };

  for (const item of items) {
    for (const c of item.perMeal) {
      registerRecipe(
        c.mealId,
        c.mealRecipeId,
        c.recipeId,
        c.recipeName,
        c.scale,
      );
    }
  }
  for (const node of data.decisionNodes) {
    registerRecipe(
      node.mealId,
      node.mealRecipeId,
      node.recipeId,
      node.recipeName,
      1,
    );
  }

  const result: MealTreeRow[] = [];
  for (const m of meals) {
    const planned = [...(recipesByMeal.get(m.id)?.values() ?? [])].sort(
      (a, b) => a.recipeName.localeCompare(b.recipeName),
    );
    if (planned.length === 0) continue;

    const mealDecisions = data.decisionNodes.filter((n) => n.mealId === m.id);
    const mealUnexpanded = data.unexpanded.filter((u) => u.mealId === m.id);

    const recipeRows: MealTreeRow[] = planned.map((entry, idx) => {
      const subRows = populateRecipeSubRows({
        mealRecipeId: entry.mealRecipeId,
        items,
        decisionNodes: mealDecisions.filter(
          (n) => n.mealRecipeId === entry.mealRecipeId,
        ),
        unexpanded: mealUnexpanded.filter(
          (u) => u.parentRecipeId === entry.recipeId,
        ),
        checked,
      });
      return {
        id: `recipe:${entry.mealRecipeId}`,
        kind: "recipe",
        mealRecipeId: entry.mealRecipeId,
        mealId: m.id,
        recipeId: entry.recipeId,
        name: entry.recipeName,
        ordinal: recipeOrdinal(planned, entry.recipeId, idx),
        scale: entry.scale,
        ingredientCount: 0,
        buyCount: 0,
        subRows,
      };
    });

    const mealRow: Extract<MealTreeRow, { kind: "meal" }> = {
      id: `meal:${m.id}`,
      kind: "meal",
      mealId: m.id,
      name: m.name || "Meal",
      date: m.date,
      recipeCount: recipeRows.length,
      buyCount: 0,
      ingredientCount: 0,
      subRows: recipeRows,
    };
    rollupBranch(mealRow);
    result.push(mealRow);
  }

  return result;
}
