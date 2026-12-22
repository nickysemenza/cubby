import { z } from "zod";

/** Clock order, with starts in minutes from household midnight and exclusive logging cutoffs. */
export const MEAL_SLOTS = {
  breakfast: { label: "Breakfast", startMinutes: 9 * 60, logBeforeHour: 10 },
  brunch: { label: "Brunch", startMinutes: 11 * 60, logBeforeHour: 12 },
  lunch: { label: "Lunch", startMinutes: 12 * 60, logBeforeHour: 15 },
  snack: { label: "Snack", startMinutes: 15 * 60, logBeforeHour: 17 },
  dinner: { label: "Dinner", startMinutes: 19 * 60, logBeforeHour: 21 },
  dessert: { label: "Dessert", startMinutes: 20 * 60, logBeforeHour: null },
} as const;

export const mealTypeValues = Object.keys(
  MEAL_SLOTS,
) as (keyof typeof MEAL_SLOTS)[];

export const mealTypeSchema = z.enum(mealTypeValues);
export type MealType = z.infer<typeof mealTypeSchema>;

/**
 * How the meal gets eaten — orthogonal to `mealType`, so "dinner, eating out"
 * is expressible. This is what separates an *intentionally* recipe-less meal
 * from one whose recipes simply haven't been added yet; zero-recipe meals were
 * always legal, but until now nothing said which of the two a given one was.
 *
 * Only `cooked` contributes to the shopping list. A `leftovers` night that
 * still points at its original recipe would otherwise buy every ingredient a
 * second time, and the eating-out kinds carry no recipes to aggregate anyway.
 *
 * `cooked` is the NOT NULL default because it is true of every meal that
 * existed before this column — a real value, not a placeholder standing in for
 * "unknown".
 */
export const mealKindValues = [
  "cooked",
  "leftovers",
  "eating_out",
  "takeout",
  "other",
] as const;

export const mealKindSchema = z.enum(mealKindValues);
export type MealKind = z.infer<typeof mealKindSchema>;

function mealSlotField<K extends keyof (typeof MEAL_SLOTS)[MealType]>(
  field: K,
) {
  return Object.fromEntries(
    mealTypeValues.map((slot) => [slot, MEAL_SLOTS[slot][field]]),
  ) as {
    readonly [Slot in MealType]: (typeof MEAL_SLOTS)[Slot][K];
  };
}

export const MEAL_TYPE_LABELS = mealSlotField("label");
export const MEAL_TYPE_START_MINUTES = mealSlotField("startMinutes");
export const LATE_LOGGING_SLOT: MealType = "snack";

export function defaultSlotForHour(hour: number): MealType {
  return (
    mealTypeValues.find((slot) => {
      const cutoff = MEAL_SLOTS[slot].logBeforeHour;
      return cutoff !== null && hour < cutoff;
    }) ?? LATE_LOGGING_SLOT
  );
}

export const MEAL_KIND_LABELS = {
  cooked: "Cooked",
  leftovers: "Leftovers",
  eating_out: "Eating out",
  takeout: "Takeout / delivery",
  other: "Other",
} as const satisfies Record<MealKind, string>;

/** Every slot is a half-hour block. */
export const MEAL_SLOT_DURATION_MINUTES = 30;

export function mealTypeRank(type: MealType | null | undefined): number {
  if (!type) return mealTypeValues.length;
  return mealTypeValues.indexOf(type);
}

export function contributesToShoppingList(kind: MealKind): boolean {
  return kind === "cooked";
}
