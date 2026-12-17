import { type MealRecipeId, mealShortcode } from "@cubby/schemas/identifiers";
import type {
  ShoppingListDecisionNode,
  ShoppingListOut,
  UnexpandedSubRecipe,
} from "@cubby/schemas/meal";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { z } from "zod";

import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { useLocalStorage } from "~/lib/hooks/use-local-storage";
import { computeDualCost } from "~/lib/quantity-presentation";
import { toggleInSet } from "~/lib/toggle-in-set";
import { showErrorToast } from "~/ui/primitives/error-details";

import { getDefaultShoppingRange } from "./meal-search";
import {
  buildShoppingRows,
  partitionShoppingRows,
  SHOPPING_CHECKED_STORAGE_KEY,
  shoppingCostInputs,
  shoppingItemKey,
  shoppingTick,
  tickCovers,
  type ShoppingTick,
  type ShoppingRow,
} from "./shopping-model";
import { useInvalidateMeals } from "./use-meal-mutations";

/** Module-level so the empty case doesn't allocate a new array each render. */
const NO_GAPS: UnexpandedSubRecipe[] = [];
const NO_DECISION_NODES: ShoppingListDecisionNode[] = [];
const NO_ROWS: ShoppingRow[] = [];
/** Stable empty default — a fresh `[]` here would churn every memo downstream. */
const NO_CHECKED: ShoppingTick[] = [];
const NO_EXCLUDED: readonly string[] = [];
const checkedKeysSchema = z.array(
  z.union([
    z.string(),
    z.object({
      key: z.string(),
      unit: z.string().nullable(),
      amount: z.number().nonnegative().nullable(),
    }),
  ]),
);
const tickKey = (tick: ShoppingTick) =>
  typeof tick === "string" ? tick : tick.key;

/**
 * The shopping list's read for a range and its excluded meals. The route
 * loader starts this same read, so the page's query picks it up.
 */
export function shoppingListRead(
  from: string | undefined,
  to: string | undefined,
  excluded: readonly string[] = NO_EXCLUDED,
) {
  const defaults = getDefaultShoppingRange();
  const range = { from: from ?? defaults.from, to: to ?? defaults.to };
  return {
    range,
    // Date-only "YYYY-MM-DD" bounds — no timezone conversion.
    options: meal.getShoppingList.queryOptions({
      ...range,
      excludedMealIds: excluded.map((id) => mealShortcode.parse(id)),
    }),
  };
}

/**
 * The shopping list's read and interaction state, owned above the renderer
 * switch so the table, the mobile cards and the matrix all read the same rows
 * and share one set of check marks.
 */
export function useShoppingList(
  from?: string,
  to?: string,
  // Controlled from the URL so a filtered list is shareable and survives a
  // reload — the same reason `from`/`to` live there.
  excluded?: readonly string[],
  onExcludedChange?: (next: ReadonlySet<string>) => void,
) {
  const read = useMemo(
    () => shoppingListRead(from, to, excluded),
    [from, to, excluded],
  );
  const excludedKeys = useMemo(
    () => new Set(excluded ?? NO_EXCLUDED),
    [excluded],
  );
  // Stored as an array — Sets don't JSON-serialize.
  const [checkedKeys, setCheckedKeys] = useLocalStorage(
    SHOPPING_CHECKED_STORAGE_KEY,
    checkedKeysSchema,
    NO_CHECKED,
  );
  const { data } = useQuery({ ...read.options, enabled: false });
  const items = useMemo(
    () => new Map(data?.items.map((item) => [shoppingItemKey(item), item])),
    [data],
  );
  const checked = useMemo(
    () =>
      new Set(
        checkedKeys.flatMap((tick) => {
          const key = tickKey(tick);
          const item = items.get(key);
          return item && tickCovers(tick, item) ? [key] : [];
        }),
      ),
    [checkedKeys, items],
  );

  const toggleChecked = useCallback(
    (key: string) => {
      const item = items.get(key);
      if (!item) return;
      setCheckedKeys((prev) => {
        const rest = prev.filter((tick) => tickKey(tick) !== key);
        return prev.some((tick) => tickCovers(tick, item))
          ? rest
          : [...rest, shoppingTick(item)];
      });
    },
    [items, setCheckedKeys],
  );
  const toggleExcluded = useCallback(
    (mealId: string) => onExcludedChange?.(toggleInSet(excludedKeys, mealId)),
    [excludedKeys, onExcludedChange],
  );
  const clearChecked = useCallback(
    () => setCheckedKeys(NO_CHECKED),
    [setCheckedKeys],
  );

  return {
    ...read,
    excluded: excludedKeys,
    toggleExcluded,
    checked,
    toggleChecked,
    clearChecked,
  };
}

/** One read's rows and sub-recipe gaps, shared by the toolbar and the list. */
export function useShoppingRows(
  data: ShoppingListOut | undefined,
  checked: ReadonlySet<string>,
  excluded: ReadonlySet<string>,
) {
  const rows = useMemo(
    () => (data ? buildShoppingRows(data.items, checked) : NO_ROWS),
    [data, checked],
  );
  // Exclusion-aware like `rows` and `columns`: switching a meal off removes its
  // ingredients from the list, so warning about what that meal couldn't break
  // down is noise about a gap you can no longer see.
  const unexpanded = useMemo(
    () => data?.unexpanded.filter((u) => !excluded.has(u.mealId)) ?? NO_GAPS,
    [data, excluded],
  );
  const decisionNodes = useMemo(
    () =>
      data?.decisionNodes.filter((n) => !excluded.has(n.mealId)) ??
      NO_DECISION_NODES,
    [data, excluded],
  );
  const { buyRows, onHandRows, coveredRows } = useMemo(
    () => partitionShoppingRows(rows),
    [rows],
  );
  const costSummary = useMemo(
    () => computeDualCost(shoppingCostInputs(buyRows)),
    [buyRows],
  );
  return {
    rows,
    buyRows,
    onHandRows,
    coveredRows,
    unexpanded,
    decisionNodes,
    costSummary,
    buyCount: buyRows.length,
    remaining: buyRows.filter((row) => !row.isChecked).length,
  };
}

/**
 * Persists cook/plan decision updates on a planned `MealRecipe` and invalidates
 * meal queries (shopping list, nutrition, preparations) without disturbing the
 * URL date range, excluded meals, or localStorage shopping ticks.
 */
export function useUpdateMealRecipeDecisions() {
  const invalidate = useInvalidateMeals();
  const mutation = useMutation(
    meal.updateRecipe.mutationOptions({
      onSuccess: () => {
        invalidate();
      },
      onError: (error) => {
        showErrorToast(error);
      },
    }),
  );

  const updateDecisions = useCallback(
    (mealRecipeId: MealRecipeId, decisions: RecipeDecisions) => {
      mutation.mutate({ id: mealRecipeId, decisions });
    },
    [mutation],
  );

  return {
    updateDecisions,
    isPending: mutation.isPending,
    pendingMealRecipeId: mutation.isPending
      ? (mutation.variables?.id ?? null)
      : null,
  };
}
