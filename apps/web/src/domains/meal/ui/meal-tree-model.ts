import {
  type IngredientAvailabilityStatus,
  needRowLabel,
  type QuantityPresentation,
  type SubRecipeBlockReason,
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
import { sumBy } from "es-toolkit";

import { hasAllocatedPantryStock } from "~/lib/meal-shopping-rules";
import {
  formatDisplayQuantity,
  resolveQuantityDisplay,
} from "~/lib/quantity-presentation";

import { recipeOrdinal, shortText } from "./meal-format";
import {
  activeDecisionNodeOption,
  isAssumedTapWater,
  isOptionalPurchase,
  shoppingItemKey,
  mealShoppingItems,
  type ShoppingRow,
} from "./shopping-model";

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
      usedCost: number | null;
      checkoutCost: number | null;
      hasAllocatedStock?: boolean;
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
      usedCost: number | null;
      checkoutCost: number | null;
      hasAllocatedStock?: boolean;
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
      usedCost: number | null;
      checkoutCost: number | null;
      hasAllocatedStock?: boolean;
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
      contributionNeedValue: number | null;
      contributionNeedUpperValue: number | null;
      contributionAmount: string;
      haveValue: number | null;
      shortLabel: string;
      status: IngredientAvailabilityStatus;
      membership: "buy" | "usuallyOnHand" | "covered";
      isTapWater: boolean;
      shortfall: number | null;
      /** High end of the shortfall when the need is a range. */
      shortfallUpper: number | null;
      /** Prorated fractional consumption cost for this specific recipe line. */
      estimatedCost: number | null;
      /** Prorated whole-package checkout cost. Null when no package price is known. */
      checkoutCost: number | null;
      /** True when recorded pantry stock covered part of this ingredient's need. */
      hasAllocatedStock?: boolean;
      presentation: QuantityPresentation | null;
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
    return resolveQuantityDisplay(
      contribution.needValue,
      item.basisUnit,
      null,
      "auto",
      contribution.needUpperValue,
    ).primary;
  }
  if (contribution.amount != null) {
    return formatDisplayQuantity(
      contribution.amount.value,
      contribution.amount.unit,
    );
  }
  return "—";
};

const decisionAmountLabel = (node: ShoppingListDecisionNode): string | null => {
  const active = activeDecisionNodeOption(node) ?? node.options[0];
  if (!active?.amount) return null;
  return formatDisplayQuantity(active.amount.value, active.amount.unit);
};

function rollupBranch(branch: MealTreeRow): {
  ingredientCount: number;
  buyCount: number;
  usedCost: number | null;
  checkoutCost: number | null;
  hasAllocatedStock: boolean;
} {
  if (branch.kind === "ingredient") {
    const isActionableBuy =
      branch.membership === "buy" &&
      !branch.isTapWater &&
      (branch.shortfall ?? 0) > 0;
    return {
      ingredientCount: 1,
      buyCount: isActionableBuy ? 1 : 0,
      usedCost: branch.estimatedCost,
      checkoutCost: branch.checkoutCost,
      hasAllocatedStock: Boolean(branch.hasAllocatedStock),
    };
  }
  let ingredientCount = 0;
  let buyCount = 0;
  let usedSum = 0;
  let checkoutSum = 0;
  let hasUsed = false;
  let hasCheckout = false;
  let checkoutComplete = true;
  let hasAllocatedStock = false;
  for (const child of branch.subRows) {
    const counts = rollupBranch(child);
    ingredientCount += counts.ingredientCount;
    buyCount += counts.buyCount;
    if (counts.hasAllocatedStock) hasAllocatedStock = true;
    if (counts.usedCost != null) {
      usedSum += counts.usedCost;
      hasUsed = true;
    }
    if (counts.checkoutCost != null) {
      checkoutSum += counts.checkoutCost;
      hasCheckout = true;
    } else if (counts.usedCost != null) {
      // One priced ingredient without a package price leaves the sum unknown.
      checkoutComplete = false;
    }
  }
  const usedCost = hasUsed ? usedSum : null;
  const checkoutCost = hasCheckout && checkoutComplete ? checkoutSum : null;
  if (
    branch.kind === "meal" ||
    branch.kind === "recipe" ||
    branch.kind === "subrecipe"
  ) {
    branch.ingredientCount = ingredientCount;
    branch.buyCount = buyCount;
    branch.usedCost = usedCost;
    branch.checkoutCost = checkoutCost;
    branch.hasAllocatedStock = hasAllocatedStock;
  }
  return {
    ingredientCount,
    buyCount,
    usedCost,
    checkoutCost,
    hasAllocatedStock,
  };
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

  // Older responses only carry recipe IDs in via. That chain can identify a
  // decision only when the target occurs once at that path.
  const subRecipeDecisionByKey = new Map<
    string,
    ShoppingListDecisionNode | null
  >();
  const decisionsByLinePath = new Map(
    decisionNodes.map((node) => [node.linePath, node]),
  );
  const matchedDecisionLinePaths = new Set<string>();
  const branchIdForLine = (linePath: string) =>
    `sub:${mealRecipeId}:line:${linePath}`;
  for (const node of decisionNodes) {
    if (node.subRecipeId) {
      const parentKey = viaKeyOf(node.via);
      const key = `${parentKey}|${node.subRecipeId}`;
      subRecipeDecisionByKey.set(
        key,
        subRecipeDecisionByKey.has(key) ? null : node,
      );
    }
  }

  const ensureViaBranch = (
    via: readonly { recipeId: RecipeShortcode; name: string }[],
    linePath?: string,
  ): SubRecipeBranch | null => {
    let parentList = rootSubRows;
    let parentMap = rootBranches;
    let branch: SubRecipeBranch | null = null;
    const prefixIds: string[] = [];
    const pathParts = linePath?.split("/");

    for (const [index, step] of via.entries()) {
      const parentKey = prefixIds.join("/");
      const decisionKey = `${parentKey}|${step.recipeId}`;
      const occurrencePath =
        pathParts && pathParts.length > via.length
          ? pathParts.slice(0, index + 1).join("/")
          : undefined;
      const exactDecision = occurrencePath
        ? decisionsByLinePath.get(occurrencePath)
        : undefined;
      const matchedDecision = occurrencePath
        ? exactDecision?.subRecipeId === step.recipeId
          ? exactDecision
          : undefined
        : (subRecipeDecisionByKey.get(decisionKey) ?? undefined);
      if (matchedDecision)
        matchedDecisionLinePaths.add(matchedDecision.linePath);

      prefixIds.push(step.recipeId);
      const branchPath = occurrencePath ?? matchedDecision?.linePath;
      const key = branchPath ? `line:${branchPath}` : step.recipeId;
      const branchId = branchPath
        ? branchIdForLine(branchPath)
        : `sub:${mealRecipeId}:${prefixIds.join("/")}`;
      let existing = parentMap.get(key);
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
          usedCost: null,
          checkoutCost: null,
          subRows: [],
        };
        existing = { row: subRow, childrenBySubId: new Map() };
        parentMap.set(key, existing);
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
    const shoppingKey = shoppingItemKey(item);
    const optional = isOptionalPurchase(item);
    const syntheticRow: ShoppingRow = {
      key: shoppingKey,
      item,
      need: item.needValue,
      shortfall: item.shortfall,
      status: item.status,
      isChecked: item.membership === "buy" && checked.has(shoppingKey),
    };
    const isTapWater = isAssumedTapWater(syntheticRow);
    const shortLabel = isTapWater ? "Tap water" : shortText(syntheticRow);

    // Co-product contributions overlap (zest and juice of the same limes), so
    // they can sum past the item's need. Prorating against the larger of the
    // two keeps the shares from adding up to more than the item costs.
    const contributionTotal = sumBy(item.perMeal, (c) => c.needValue ?? 0);
    const shareBasis =
      item.needValue != null
        ? Math.max(item.needValue, contributionTotal)
        : null;

    for (const contribution of item.perMeal) {
      if (contribution.mealRecipeId !== mealRecipeId) continue;
      // Prorate fractional consumption cost to this specific contribution so a
      // shared pantry item like oil never stamps its whole-week total onto each recipe.
      const share =
        contribution.needValue != null && shareBasis != null && shareBasis > 0
          ? contribution.needValue / shareBasis
          : item.perMeal.length === 1
            ? 1
            : null;
      const proratedUsedCost =
        item.estimatedCost != null && share != null && !optional
          ? item.estimatedCost * share
          : null;
      const proratedCheckoutCost =
        item.checkoutCost != null && share != null && !optional
          ? item.checkoutCost * share
          : null;

      const leaf: Extract<MealTreeRow, { kind: "ingredient" }> = {
        id: `ing:${mealRecipeId}:${shoppingKey}:${contribution.lineIndex}:${leafIndex++}`,
        kind: "ingredient",
        ingredientId: item.ingredientId,
        name: needRowLabel(item),
        basisUnit: item.basisUnit,
        contributionNeedValue: contribution.needValue,
        contributionNeedUpperValue: contribution.needUpperValue ?? null,
        contributionAmount: formatContributionAmount(item, contribution),
        haveValue: item.haveValue,
        shortLabel,
        status: item.status,
        membership: isTapWater ? "usuallyOnHand" : item.membership,
        isTapWater,
        shortfall: item.shortfall,
        shortfallUpper: item.shortfallUpper ?? null,
        estimatedCost: proratedUsedCost,
        checkoutCost: proratedCheckoutCost,
        hasAllocatedStock: hasAllocatedPantryStock(item),
        presentation: item.presentation,
        shoppingKey,
        isChecked: syntheticRow.isChecked,
        subRows: [],
      };
      if (contribution.via.length === 0) {
        rootSubRows.push(leaf);
      } else {
        const parent = ensureViaBranch(contribution.via, contribution.linePath);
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
    const gapDecision = subRecipeDecisionByKey.get(
      `${viaKeyOf(gap.via)}|${gap.recipeId}`,
    );
    const gapKey = gapDecision ? `line:${gapDecision.linePath}` : gap.recipeId;
    if (!parentMap.has(gapKey)) {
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
          ? formatDisplayQuantity(gap.amount.value, gap.amount.unit)
          : null,
        ingredientCount: 0,
        buyCount: 0,
        usedCost: null,
        checkoutCost: null,
        subRows: [],
      };
      parentMap.set(gapKey, { row: subRow, childrenBySubId: new Map() });
      targetList.push(subRow);
    }
  }

  // 3. Place any decision nodes that were pruned (marked "Already made",
  //    excluded, or switched to a store-bought ingredient option) or pure
  //    choice/optional lines so users can always inspect and toggle them inline.
  const decisionParents = decisionNodes.map((node) =>
    ensureViaBranch(node.via, node.linePath),
  );
  for (const [index, node] of decisionNodes.entries()) {
    if (matchedDecisionLinePaths.has(node.linePath)) continue;
    const targetList = decisionParents[index]?.row.subRows ?? rootSubRows;

    if (node.subRecipeId && node.options.length <= 1) {
      targetList.unshift({
        id: branchIdForLine(node.linePath),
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
        usedCost: null,
        checkoutCost: null,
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
  const items = mealShoppingItems(shopping?.items ?? [], mealId);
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
    const unexpanded = allUnexpanded.filter((gap) =>
      gap.mealRecipeId
        ? gap.mealRecipeId === mr.id
        : gap.parentRecipeId === mr.recipeId &&
          recipes.filter((candidate) => candidate.recipeId === mr.recipeId)
            .length === 1,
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
      usedCost: null,
      checkoutCost: null,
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
      node.scale ?? 1,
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
        unexpanded: mealUnexpanded.filter((gap) =>
          gap.mealRecipeId
            ? gap.mealRecipeId === entry.mealRecipeId
            : gap.parentRecipeId === entry.recipeId &&
              planned.filter(
                (candidate) => candidate.recipeId === entry.recipeId,
              ).length === 1,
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
        usedCost: null,
        checkoutCost: null,
        subRows,
      };
    });

    const mealRow: Extract<MealTreeRow, { kind: "meal" }> = {
      id: `meal:${m.id}`,
      kind: "meal",
      mealId: m.id,
      name: m.displayName,
      date: m.date,
      recipeCount: recipeRows.length,
      buyCount: 0,
      ingredientCount: 0,
      usedCost: null,
      checkoutCost: null,
      subRows: recipeRows,
    };
    rollupBranch(mealRow);
    result.push(mealRow);
  }

  return result;
}
