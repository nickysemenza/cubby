import {
  AVAILABILITY_STATUS_LABELS,
  type IngredientAvailabilityStatus,
  type StockRange,
  type UnallocatedReason,
} from "@cubby/schemas/availability";
import type { ShoppingListItem } from "@cubby/schemas/meal";
import {
  MEAL_TYPE_LABELS,
  type MealType,
} from "@cubby/schemas/meal-classification";

import { formatCalendarDay } from "~/lib/date-format";
import { isOptionalPurchase } from "~/lib/meal-shopping-rules";
import {
  formatDisplayQuantity,
  resolvePackageBuy,
  resolveQuantityDisplay,
  resolveRangedShort,
  type UnitSystemPreference,
} from "~/lib/quantity-presentation";

import type { ShoppingRow } from "./shopping-model";

/**
 * Format a shopping-list need/have/shortfall amount using the shared
 * multi-unit display formatter (whole g/ml >= 10, trimmed decimals for
 * kg/L/lb/oz/fl oz, fractions only for cups/tbsp/tsp).
 */
export const formatAmount = (value: number, unit: string | null): string =>
  formatDisplayQuantity(value, unit);

/**
 * How an unnamed meal identifies itself — by its day. Shared so the table's
 * Name column, its delete dialog, and the Problems section can't disagree
 * about what a nameless row is called.
 */
export const mealDateLabel = (meal: { date: string }): string =>
  formatCalendarDay(meal.date, "weekdayMonthDay");

/**
 * How a meal names itself in a list: its own name, else what's planned in it,
 * else its slot, else the day.
 *
 * The slot step is why this is shared rather than re-inlined. Three surfaces
 * had grown their own version ending in a bare "Untitled meal", which is
 * exactly wrong for the common recipe-less case — an eating-out dinner is not
 * untitled, it's dinner. Matches the calendar title's own fallback order.
 */
export const mealListLabel = (meal: {
  name: string | null;
  date: string;
  mealType: MealType | null;
  recipes?: { recipe: { name: string } }[];
}): string =>
  meal.name ||
  (meal.recipes ?? []).map((r) => r.recipe.name).join(", ") ||
  (meal.mealType ? MEAL_TYPE_LABELS[meal.mealType] : "") ||
  mealDateLabel(meal);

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

// The four amount cells every shopping renderer shows. Written once here so
// the table, the mobile card and the matrix can't render the same row by three
// slightly different rules.

export const needText = (
  row: ShoppingRow,
  preference: UnitSystemPreference = "auto",
): string => {
  if (row.need == null || row.item.quantityIssues.length > 0) {
    return `Quantity unresolved${row.item.perMeal.some((c) => c.amount != null) ? ": " + row.item.perMeal.map((c) => (c.amount == null ? "unspecified" : formatAmount(c.amount.value, c.amount.unit))).join(" + ") : ""}`;
  }
  const resolved = resolveQuantityDisplay(
    row.need,
    row.item.basisUnit,
    row.item.presentation,
    preference,
    row.item.needUpperValue,
  );
  return resolved.secondary
    ? `${resolved.primary} · ${resolved.secondary}`
    : resolved.primary;
};

export const haveText = (
  row: ShoppingRow,
  preference: UnitSystemPreference = "auto",
): string => {
  if (row.item.haveValue == null) return "—";
  return resolveQuantityDisplay(
    row.item.haveValue,
    row.item.basisUnit,
    row.item.presentation,
    preference,
  ).primary;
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

/**
 * Neutral foreground ink for normal grocery buys; reserve semantic warning /
 * destructive color for genuine partial shortages or unit errors.
 */
export const shortClass = (row: ShoppingRow): string => {
  if (row.item.membership === "usuallyOnHand") return "text-muted-foreground";
  if (row.status === "unconvertible") return "text-destructive";
  if (row.status === "short") return "text-warning-ink";
  if (row.shortfall == null) return "text-warning-ink";
  return row.shortfall > 0 ? "text-foreground" : "text-muted-foreground";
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

export const UNALLOCATED_LABELS = {
  missingAmount: "No amount given",
  optional: "Optional, no stock held",
  unmeasured: "To taste",
  incompatibleNeeds: "Units can't be added",
  incomparableStock: "Stock in other units",
} as const satisfies Record<UnallocatedReason, string>;

export const statusLabel = (status: IngredientAvailabilityStatus): string =>
  AVAILABILITY_STATUS_LABELS[status];
