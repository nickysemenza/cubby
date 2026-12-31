import type { AggregatedNeed } from "@cubby/schemas/availability";
import type { ShoppingListItem } from "@cubby/schemas/meal";
import {
  type MealType,
  mealTypeRank,
} from "@cubby/schemas/meal-classification";

import type { DualCostItemInput } from "./quantity-presentation-core";

const TAP_WATER_NAMES = new Set([
  "water",
  "tap water",
  "cold water",
  "warm water",
  "hot water",
  "boiling water",
  "ice water",
]);

/**
 * The order meals take stock in: by day, then by slot like the calendar. The
 * sort is stable, so one slot's meals keep the order they were read in.
 */
export const inStockOrder = <
  T extends { date: string; mealType: MealType | null },
>(
  meals: readonly T[],
): T[] =>
  meals.toSorted(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      mealTypeRank(a.mealType) - mealTypeRank(b.mealType),
  );

type ShoppingNeed = Omit<AggregatedNeed, "sources">;

/** Assume access to tap water only when no specific product or stock is recorded. */
export const isAssumedTapWaterItem = (item: ShoppingNeed): boolean =>
  item.product == null &&
  item.haveValue == null &&
  TAP_WATER_NAMES.has((item.alternateName ?? item.name).trim().toLowerCase());

export const shoppingMembership = (
  item: ShoppingNeed,
): ShoppingListItem["membership"] => {
  // A pantry assumption for the ingredient cannot cover an exact product pin.
  if (item.product == null && item.usuallyOnHand) return "usuallyOnHand";
  const coveredByStock =
    item.covered && (!item.usuallyOnHand || item.status === "ok");
  if (
    coveredByStock &&
    item.quantityIssues.length === 0 &&
    item.shortfallUpper == null
  )
    return "covered";
  return isAssumedTapWaterItem(item) ? "usuallyOnHand" : "buy";
};

/** A fully resolved range whose low end is covered can be made without a purchase. */
export const isOptionalPurchase = (item: ShoppingNeed): boolean =>
  item.status === "ok" &&
  item.shortfallUpper != null &&
  item.shortfallUpper > 0 &&
  item.quantityIssues.length === 0;

/** True when recorded inventory was allocated toward this item's need. */
export const hasAllocatedPantryStock = (
  item: Pick<ShoppingListItem, "haveValue" | "perMeal" | "stock">,
): boolean => {
  const turns = item.perMeal.flatMap((c) =>
    c.allocation ? [c.allocation] : [],
  );
  if (turns.length > 0) {
    return turns.some((turn) => turn.used.most > 0);
  }
  const drawn = (item.stock ?? []).flatMap((s) =>
    s.quantities ? [s.quantities.used] : [],
  );
  if (drawn.length > 0) {
    return drawn.some((used) => used.most > 0);
  }
  return (item.haveValue ?? 0) > 0;
};

export const shoppingPurchaseCostInputs = (
  items: readonly ShoppingListItem[],
): DualCostItemInput[] =>
  items
    .filter(
      (item) =>
        item.membership === "buy" &&
        !isAssumedTapWaterItem(item) &&
        !isOptionalPurchase(item),
    )
    .map((item) => ({
      estimatedCost: item.estimatedCost,
      checkoutCost: item.checkoutCost,
      shortfall: item.shortfallUpper ?? item.shortfall,
      presentation: item.presentation,
      hasAllocatedStock: hasAllocatedPantryStock(item),
    }));
