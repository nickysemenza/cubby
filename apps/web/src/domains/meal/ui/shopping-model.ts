import {
  type IngredientAvailabilityStatus,
  needRowLabel,
  type NeedVia,
  type StockRange,
} from "@cubby/schemas/availability";
import type {
  MealRecipeId,
  MealShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type {
  ShoppingListContribution,
  ShoppingListDecisionNode,
  ShoppingListItem,
  ShoppingListOut,
} from "@cubby/schemas/meal";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";

import {
  shoppingMembership,
  isAssumedTapWaterItem,
  shoppingPurchaseCostInputs,
} from "~/lib/meal-shopping-rules";
import {
  applySubRecipeDecision,
  type RecipeLineDecisionPatch,
} from "~/lib/recipe-decisions";

import { needText, shortText } from "./meal-format";

export { isOptionalPurchase } from "~/lib/meal-shopping-rules";

// The shared model behind every shopping-list renderer (desktop table, mobile
// cards, matrix). Membership, per-row need, status and order are decided here
// exactly once, so the three surfaces cannot disagree about what you need to
// buy.
//
// It stays React-free so it's testable as plain data. The coverage verdict and
// the epsilon it needs live in recipebridge (`availability_status_for`), so
// excluding a meal client-side can't drift from the server's own scoring.

export type ShoppingRow = {
  /** Stable per-ingredient key; also the check-off key. */
  key: string;
  item: ShoppingListItem;
  /** Need after meal exclusions. */
  need: number | null;
  /** Null when on-hand is unknown — see `shoppingListItem.shortfall`. */
  shortfall: number | null;
  status: IngredientAvailabilityStatus;
  isChecked: boolean;
};

/** The row's check-off key: the ingredient, or one of its separate rows. */
export const shoppingItemKey = (
  item: Pick<ShoppingListItem, "key" | "ingredientId" | "name">,
): string => item.key ?? item.ingredientId ?? item.name;

/** Keep the original string ticks readable. New checks cover at most the
 * reviewed shortfall, in the same unit. A larger need reopens the row. */
export type ShoppingTick =
  | string
  | { key: string; unit: string | null; amount: number | null };
export function shoppingTick(item: ShoppingListItem) {
  return {
    key: shoppingItemKey(item),
    unit: item.basisUnit,
    amount: item.shortfallUpper ?? item.shortfall,
  };
}
export function tickCovers(tick: ShoppingTick, item: ShoppingListItem) {
  const need = shoppingTick(item);
  if (typeof tick === "string") return tick === need.key;
  return (
    tick.key === need.key &&
    tick.unit === need.unit &&
    (tick.amount === null || need.amount === null
      ? tick.amount === need.amount
      : tick.amount >= need.amount)
  );
}

/** Cost inputs for a set of rows, leaving out purchases that are optional. */
export const shoppingCostInputs = (rows: readonly ShoppingRow[]) =>
  shoppingPurchaseCostInputs(rows.map((row) => row.item));

/** An item's contributions from meals that are still switched on. */
export const visibleContributions = (
  item: ShoppingListItem,
  excluded: ReadonlySet<string>,
): ShoppingListContribution[] =>
  item.perMeal.filter((c) => !excluded.has(c.mealId));

const sumRanges = (ranges: readonly StockRange[]): StockRange => ({
  least: ranges.reduce((sum, range) => sum + range.least, 0),
  most: ranges.reduce((sum, range) => sum + range.most, 0),
});

/**
 * What a row's meals take from stock and leave behind, or null when none of it
 * compares with the need. Each contribution already carries its own turn; this
 * only reads the last one's remainder and totals the products drawn on.
 */
export const rowStockUse = (
  item: Pick<ShoppingListItem, "stock" | "perMeal">,
): { used: StockRange; left: StockRange } | null => {
  const left = item.perMeal.findLast((c) => c.allocation)?.allocation?.left;
  const drawn = (item.stock ?? []).flatMap((s) =>
    s.quantities ? [s.quantities.used] : [],
  );
  return left && drawn.length > 0 ? { used: sumRanges(drawn), left } : null;
};

/** What a group of contributions goes without, or null when none is allocated. */
export const unmetAcross = (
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

/** Stock reaches some of a row's need, so which meal goes short is worth saying. */
export const isPartlyStocked = (item: ShoppingListItem): boolean => {
  const allocated = item.perMeal.flatMap((c) => c.allocation ?? []);
  return (
    allocated.some((turn) => turn.used.most > 0) &&
    allocated.some((turn) => turn.unmet.most > 0)
  );
};

/**
 * A short meal can act on the list when its row is something to buy. Every
 * short meal of a row shares that row's one entry, so acting twice adds nothing.
 */
export const hasShortfallAction = (
  row: ShoppingRow,
  contribution: ShoppingListContribution,
): boolean =>
  row.item.membership === "buy" &&
  !isAssumedTapWater(row) &&
  (contribution.allocation?.unmet.most ?? 0) > 0;

/** A row's visible contributions, keyed: one line can reach an ingredient twice. */
export const keyedContributions = (
  row: ShoppingRow,
  excluded: ReadonlySet<string>,
): { id: string; contribution: ShoppingListContribution }[] =>
  visibleContributions(row.item, excluded).map((contribution, index) => ({
    id: `${row.key}::${contribution.lineIndex}:${contribution.via.map((v) => v.recipeId).join("/")}:${index}`,
    contribution,
  }));

export const isAssumedTapWater = (row: ShoppingRow): boolean =>
  row.item.membership !== "covered" && isAssumedTapWaterItem(row.item);

/** Partition shopping rows consistently into Buy, Assumed/Tap Water, and Covered. */
export const partitionShoppingRows = (rows: readonly ShoppingRow[]) => {
  const buyRows: ShoppingRow[] = [];
  const onHandRows: ShoppingRow[] = [];
  const coveredRows: ShoppingRow[] = [];
  for (const row of rows) {
    if (row.item.membership === "covered") {
      coveredRows.push(row);
    } else if (
      row.item.membership === "usuallyOnHand" ||
      isAssumedTapWater(row)
    ) {
      onHandRows.push(row);
    } else {
      buyRows.push(row);
    }
  }
  return { buyRows, onHandRows, coveredRows };
};

/** Server-owned needs and membership; default alphabetical order with checked items last. */
export const buildShoppingRows = (
  items: readonly ShoppingListItem[],
  checked: ReadonlySet<string>,
): ShoppingRow[] =>
  items
    .map((item) => {
      const key = shoppingItemKey(item);
      return {
        key,
        item,
        need: item.needValue,
        shortfall: item.shortfall,
        status: item.status,
        isChecked:
          item.membership === "buy" &&
          !isAssumedTapWaterItem(item) &&
          checked.has(key),
      };
    })
    .sort(
      (a, b) =>
        Number(a.isChecked) - Number(b.isChecked) ||
        a.item.name.localeCompare(b.item.name),
    );

/** One column of the matrix: a single planned (meal, recipe) line. */
export type ShoppingLineColumn = {
  /** `lineIndex` as a string — see `shoppingListContribution.lineIndex`. */
  key: string;
  mealId: string;
  mealName: string | null;
  date: string;
  recipeId: string;
  recipeName: string;
  scale: number;
};

export type ShoppingMealGroup = {
  mealId: string;
  label: string;
  columnKeys: string[];
};

/**
 * The matrix's column axis, derived from the contributions themselves —
 * `meals[]` carries no recipes, so the planned lines only appear inside
 * `items[].perMeal`.
 *
 * Ordered by `meals[]` rather than by whichever ingredient happened to mention
 * a line first, then by planned line: left to right is the order stock is used
 * in. Keyed on `lineIndex`, so a meal that plans the same recipe twice stays
 * two columns instead of silently collapsing into one.
 */
export const buildShoppingColumns = (
  data: Pick<ShoppingListOut, "meals" | "items">,
  excluded: ReadonlySet<string>,
) => {
  // Widened to plain string: these are lookup/display keys, and the column
  // model deliberately isn't branded.
  const mealOrder = new Map<string, number>(
    data.meals.map((m, i) => [m.id, i] as const),
  );
  const byKey = new Map<string, ShoppingLineColumn>();

  for (const item of data.items) {
    for (const c of visibleContributions(item, excluded)) {
      const key = String(c.lineIndex);
      if (byKey.has(key)) continue;
      byKey.set(key, {
        key,
        mealId: c.mealId,
        mealName: c.mealName,
        date: c.date,
        recipeId: c.recipeId,
        recipeName: c.recipeName,
        scale: c.scale,
      });
    }
  }

  const columns = [...byKey.values()].sort(
    (a, b) =>
      (mealOrder.get(a.mealId) ?? Number.MAX_SAFE_INTEGER) -
        (mealOrder.get(b.mealId) ?? Number.MAX_SAFE_INTEGER) ||
      Number(a.key) - Number(b.key),
  );

  // Consecutive runs only — the sort above already puts a meal's lines
  // together, and gathering non-adjacent ones would mean reordering columns.
  const groups: ShoppingMealGroup[] = [];
  for (const column of columns) {
    const last = groups.at(-1);
    if (last && last.mealId === column.mealId) {
      last.columnKeys.push(column.key);
      continue;
    }
    groups.push({
      mealId: column.mealId,
      label: column.mealName || "Meal",
      columnKeys: [column.key],
    });
  }

  return { columns, groups };
};

export type ShoppingDecisionGroup = {
  mealRecipeId: MealRecipeId;
  mealId: MealShortcode;
  mealName: string | null;
  date: string;
  recipeId: RecipeShortcode;
  recipeName: string;
  nodes: ShoppingListDecisionNode[];
};

/** Group active shopping-list decision nodes by planned `(meal, recipe)` occurrence. */
export const groupShoppingDecisionNodes = (
  data: Pick<ShoppingListOut, "meals" | "decisionNodes">,
  excluded: ReadonlySet<string>,
): ShoppingDecisionGroup[] => {
  const mealOrder = new Map<string, number>(
    data.meals.map((m, i) => [m.id, i] as const),
  );
  const byMealRecipe = new Map<string, ShoppingDecisionGroup>();

  for (const node of data.decisionNodes) {
    if (excluded.has(node.mealId)) continue;
    const existing = byMealRecipe.get(node.mealRecipeId);
    if (existing) {
      existing.nodes.push(node);
      continue;
    }
    byMealRecipe.set(node.mealRecipeId, {
      mealRecipeId: node.mealRecipeId,
      mealId: node.mealId,
      mealName: node.mealName,
      date: node.date,
      recipeId: node.recipeId,
      recipeName: node.recipeName,
      nodes: [node],
    });
  }

  return [...byMealRecipe.values()].sort(
    (a, b) =>
      (mealOrder.get(a.mealId) ?? Number.MAX_SAFE_INTEGER) -
        (mealOrder.get(b.mealId) ?? Number.MAX_SAFE_INTEGER) ||
      a.recipeName.localeCompare(b.recipeName) ||
      a.mealRecipeId.localeCompare(b.mealRecipeId),
  );
};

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

/** Find the innermost sub-recipe `via` entry on a contribution that matches active decision nodes. */
export const findSubRecipeDecisionNodesForContribution = (
  contribution: Pick<ShoppingListContribution, "mealRecipeId" | "via">,
  decisionNodes: readonly ShoppingListDecisionNode[],
): { via: NeedVia; nodes: ShoppingListDecisionNode[] } | null => {
  for (let i = contribution.via.length - 1; i >= 0; i -= 1) {
    const via = contribution.via[i]!;
    const matching = decisionNodes.filter(
      (node) =>
        node.mealRecipeId === contribution.mealRecipeId &&
        node.subRecipeId === via.recipeId,
    );
    if (matching.length > 0) {
      return { via, nodes: matching };
    }
  }
  return null;
};

/**
 * One check-off bucket, deliberately NOT keyed by date range.
 *
 * It used to be `…:${from}:${to}`, which meant nudging either end of the range
 * mid-shop silently swapped in an empty set and lost every tick — the one
 * moment the list is actually in use. Row keys are `shoppingItemKey`
 * (the ingredient), which don't depend on the range at all, so a single
 * bucket restores the ticks whatever window you land on. Ticks persist until
 * cleared explicitly; that's what `clear checked` is for.
 */
export const SHOPPING_CHECKED_STORAGE_KEY = "cubby:shopping-checked";

/**
 * The list as plain text, for the clipboard or a message.
 *
 * A pure function of the same rows the renderers draw, so the copied list and
 * the on-screen one can't diverge. Checked rows are kept and marked rather than
 * dropped: the point of copying mid-shop is to hand someone the whole list,
 * including what's already in the cart.
 */
export const shoppingRowsToText = (
  rows: readonly ShoppingRow[],
  range: { from: string; to: string },
  warnings: readonly string[] = [],
  preference?: import("~/lib/quantity-presentation").UnitSystemPreference,
): string => {
  const lines: string[] = [`Shopping list · ${range.from} to ${range.to}`];
  const { buyRows, onHandRows, coveredRows } = partitionShoppingRows(rows);
  for (const [membership, heading, section] of [
    ["buy", "To buy", buyRows],
    ["usuallyOnHand", "Usually on hand & tap water", onHandRows],
    ["covered", "Recorded stock covers", coveredRows],
  ] as const) {
    if (section.length === 0) continue;
    lines.push("", heading);
    for (const row of section) {
      const box = membership === "buy" ? (row.isChecked ? "[x] " : "[ ] ") : "";
      const quantity =
        membership === "buy"
          ? shortText(row, preference)
          : needText(row, preference);
      const exactNeed =
        membership === "buy" && row.item.presentation?.package != null
          ? ` (${needText(row, preference)})`
          : "";
      lines.push(
        `${box}${needRowLabel(row.item)} — ${quantity}${exactNeed}${membership === "usuallyOnHand" ? " required (assumed available)" : ""}`,
      );
      if (row.item.quantityIssues.length > 0)
        lines.push(`  Quantity unresolved: ${needText(row, preference)}`);
    }
  }
  if (warnings.length > 0)
    lines.push("", "Incomplete recipe information", ...warnings);
  return lines.join("\n");
};
