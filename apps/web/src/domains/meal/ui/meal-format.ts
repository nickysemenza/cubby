import type {
  IngredientAvailabilityStatus,
  StockRange,
} from "@cubby/schemas/availability";
import type { ShoppingListItem } from "@cubby/schemas/meal";

import { isOptionalPurchase } from "~/lib/meal-shopping-rules";
import {
  resolvePackageBuy,
  resolveQuantityDisplay,
  resolveRangedShort,
  type UnitSystemPreference,
} from "~/lib/quantity-presentation";

import type { ShoppingRow } from "./shopping-model";

/** Text-color class per availability status (warm semantic tokens). */
export const statusClass = (status: IngredientAvailabilityStatus): string => {
  switch (status) {
    case "ok":
      return "text-positive";
    case "short":
      return "text-warning-ink";
    case "missing":
      return "text-destructive";
    default:
      return "text-muted-foreground";
  }
};

/** "?" when on-hand is unknown — distinct from a real, covered zero ("✓"). */
export const shortText = (
  row: ShoppingRow,
  preference: UnitSystemPreference = "auto",
): string => {
  if (row.item.membership === "usuallyOnHand") return "Assumed";
  if (row.item.quantityIssues.length > 0) return "Quantity unresolved";
  if (row.shortfall == null) return "?";
  if (row.item.shortfallUpper != null) {
    const { short, action } = resolveRangedShort(
      row.shortfall,
      row.item.shortfallUpper,
      isOptionalPurchase(row.item),
      row.item.basisUnit,
      row.item.presentation,
      preference,
    );
    return action ? `${short} · ${action}` : short;
  }
  if (row.shortfall <= 0) return "✓";
  return resolvePackageBuy(
    row.shortfall,
    row.item.basisUnit,
    row.item.presentation,
    preference,
  ).plainText;
};

/** A stock figure in its row's display unit, with both ends when it is a range. */
export const stockRangeText = (
  range: StockRange,
  item: Pick<ShoppingListItem, "basisUnit" | "presentation">,
  preference: UnitSystemPreference = "auto",
): string =>
  resolveQuantityDisplay(
    range.least,
    item.basisUnit,
    item.presentation,
    preference,
    range.most > range.least ? range.most : null,
  ).primary;

export const recipeOrdinal = (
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
