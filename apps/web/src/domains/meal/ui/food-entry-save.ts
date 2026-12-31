import type { DiaryFoodDraft, DiaryLogInput } from "@cubby/schemas/diary";
import type {
  LedgerPartyShortcode,
  MealShortcode,
} from "@cubby/schemas/identifiers";
import { saveMealFoodInput } from "@cubby/schemas/meal";
import type { MealType } from "@cubby/schemas/meal-classification";

import { scaleFoodNutrients } from "./diary-model";

export type LogFood = DiaryLogInput["entries"][number];
type ManualFood = Extract<DiaryFoodDraft, { sourceKind: "manual" }>;

export function manualFoodEntry(
  draft: Omit<ManualFood, "sourceKind" | "ledgerPartyId">,
  ledgerPartyId: LedgerPartyShortcode,
  scale = 1,
) {
  const nutrients =
    scale === 1
      ? draft.nutrients
      : Object.fromEntries(
          Object.entries(scaleFoodNutrients(draft.nutrients, scale)).map(
            ([key, value]) => [key, Math.round(value * 10) / 10],
          ),
        );
  return {
    ...draft,
    sourceKind: "manual" as const,
    ledgerPartyId,
    name: draft.name.trim(),
    amount: draft.amount && {
      ...draft.amount,
      value: draft.amount.value * scale,
    },
    nutrients,
  };
}

function forMeal<Entry extends object>(mealId: MealShortcode, entry: Entry) {
  return { ...entry, mealId };
}

export function existingMealFood(mealId: MealShortcode, entry: object) {
  return saveMealFoodInput.safeParse(forMeal(mealId, entry));
}

export function diaryFoodWrite(
  target: {
    mealId: MealShortcode | "new";
    newSlotType: MealType;
    selectedMealType: MealType | null | undefined;
    date: string;
  },
  entries: LogFood[],
) {
  const { mealId, newSlotType, selectedMealType, date } = target;
  if (
    mealId === "new" ||
    (selectedMealType && entries.some((entry) => entry.sourceKind === "usda"))
  ) {
    return {
      kind: "slot" as const,
      input: {
        date,
        mealType: selectedMealType ?? newSlotType,
        targetMealId: mealId === "new" ? undefined : mealId,
        entries,
      },
    };
  }
  return {
    kind: "meal" as const,
    input: { entries: entries.map((entry) => forMeal(mealId, entry)) },
  };
}
