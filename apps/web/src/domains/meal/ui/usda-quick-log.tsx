import type { DiaryLogInput } from "@cubby/schemas/diary";
import type { MealFoodAmount } from "@cubby/schemas/meal";
import type { UsdaFoodListRow } from "@cubby/schemas/usda";
import { useState } from "react";

import { UsdaFoodSearchField } from "~/entity/picker/with-usda-food-search";
import { servingBasisUnit } from "~/lib/unit-mapping-utils";
import { Button } from "~/ui/primitives/button";
import { Stack } from "~/ui/surfaces/stack";

import { FoodAmountEditor } from "./food-amount-editor";

export type UsdaLogFood = Omit<
  Extract<DiaryLogInput["entries"][number], { sourceKind: "usda" }>,
  "ledgerPartyId"
>;

export function usdaLogAmount(
  amount: MealFoodAmount | null,
): UsdaLogFood["amount"] | null {
  if (!amount) return null;
  const { value, unit } = amount;
  return unit === "g" || unit === "ml" ? { value, unit } : null;
}

export function UsdaQuickLog({
  isSubmitting,
  onLog,
}: {
  isSubmitting: boolean;
  onLog: (food: UsdaLogFood, name: string) => Promise<boolean>;
}) {
  const [food, setFood] = useState<UsdaFoodListRow | null>(null);
  const [searchVersion, setSearchVersion] = useState(0);
  return (
    <fieldset disabled={isSubmitting} className="min-w-0">
      <Stack gap="sm">
        <UsdaFoodSearchField key={searchVersion} onSelect={setFood} />
        {food && (
          <UsdaQuickLogAmount
            key={food.fdc_id}
            food={food}
            isSubmitting={isSubmitting}
            onLog={async (entry) => {
              if (await onLog(entry, food.foodInfo.description)) {
                setFood(null);
                setSearchVersion((version) => version + 1);
              }
            }}
          />
        )}
      </Stack>
    </fieldset>
  );
}

function UsdaQuickLogAmount({
  food,
  isSubmitting,
  onLog,
}: {
  food: UsdaFoodListRow;
  isSubmitting: boolean;
  onLog: (entry: UsdaLogFood) => Promise<void>;
}) {
  const [amount, setAmount] = useState<MealFoodAmount | null>(() => ({
    value: 100,
    unit: servingBasisUnit(food),
  }));
  const [portion, setPortion] = useState<MealFoodAmount>();
  const resolved = usdaLogAmount(amount);

  return (
    <Stack gap="sm">
      <FoodAmountEditor
        amount={amount}
        onChange={(next, namedPortion) => {
          setAmount(next);
          setPortion(namedPortion);
        }}
        sourceKind="usda"
        food={food}
      />
      <Button
        type="button"
        className="self-end"
        disabled={!resolved || isSubmitting}
        onClick={() => {
          if (!resolved) return;
          void onLog({
            sourceKind: "usda",
            fdcId: food.fdc_id,
            amount: resolved,
            portionDescription: portion?.unit,
            evidence: portion ? { serving: portion } : undefined,
            isEstimate: false,
          });
        }}
      >
        {isSubmitting ? "Logging…" : "Log USDA food"}
      </Button>
    </Stack>
  );
}
