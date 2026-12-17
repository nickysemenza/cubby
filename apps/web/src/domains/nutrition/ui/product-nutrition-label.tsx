import type { ProductNutritionDisplay } from "@cubby/schemas/product-read-fields";
import type { UnitMapping } from "@cubby/schemas/unitmapping";
import type {
  FoodSummaryCompact,
  NutrientsPer100,
  NutrientKey,
} from "@cubby/schemas/usda-food";
import { useMemo, useState } from "react";

import { sourceNutritionEstimate, trimAmount } from "~/lib/nutrition-format";
import { safeConvertAmount } from "~/lib/recipe-costing";
import { toWFoodInput, usdaNutrientBasis } from "~/lib/unit-mapping-utils";
import { wasm } from "~/lib/wasm";
import { Picker } from "~/ui/forms/picker";
import { Description } from "~/ui/primitives/description";
import { Stack } from "~/ui/surfaces/stack";

import { NutritionLabel } from "./nutrition-label";

/** A gram-based package label takes precedence over serving conversions and USDA portions. */
const resolveServingBasis = (
  mappings: UnitMapping[],
  basis: "g" | "ml",
  labelServingGrams?: number,
): { label: string; amount: number } | null => {
  if (basis === "g" && labelServingGrams != null && labelServingGrams > 0) {
    return { label: "1 serving", amount: labelServingGrams };
  }
  const kind = basis === "ml" ? "volume" : "weight";
  const serving = safeConvertAmount(
    { value: 1, unit: "serving" },
    mappings,
    kind,
  );
  if (
    serving.isOk() &&
    serving.value.unit === basis &&
    Number.isFinite(serving.value.value) &&
    serving.value.value > 0
  ) {
    return { label: "1 serving", amount: serving.value.value };
  }
  return null;
};

/**
 * Product-detail nutrition label with a per-100-basis / per-serving toggle
 * (basis is "g", or "ml" for mL-serving branded foods). The per-serving view
 * is linear scaling of the USDA per-100-basis record by the resolved basis
 * amount — the same arithmetic the serving-alias preview and
 * `scaleNutrition` do; the basis amount itself comes from the WASM graph.
 */
export function ProductNutritionLabel({
  nutrients,
  mappings,
  food,
  servingGrams,
  usda,
  inferredZeroNutrients = [],
}: {
  nutrients: NutrientsPer100;
  mappings: UnitMapping[];
  food?: FoodSummaryCompact | null;
  /** A package label's stated serving grams — see `resolveServingBasis`. */
  servingGrams?: number;
  usda?: ProductNutritionDisplay["usda"];
  inferredZeroNutrients?: readonly NutrientKey[];
}) {
  const nutrientBasis = useMemo(
    () =>
      servingGrams != null && servingGrams > 0
        ? "g"
        : usdaNutrientBasis(mappings),
    [mappings, servingGrams],
  );
  const options = useMemo(() => {
    const serving = resolveServingBasis(mappings, nutrientBasis, servingGrams);
    const portions =
      food && nutrientBasis === "g"
        ? wasm
            .food_portion_options(toWFoodInput(food))
            .map(({ label, grams }) => ({
              label: "1 " + label,
              amount: grams,
            }))
        : [];
    return serving ? [serving, ...portions] : portions;
  }, [food, mappings, nutrientBasis, servingGrams]);
  const [view, setView] = useState("per100");
  const basis = options.find((option) => option.label === view);

  const scaled = useMemo(() => {
    if (!basis) return nutrients;
    const factor = basis.amount / 100;
    return Object.fromEntries(
      Object.entries(nutrients).map(([code, value]) => [code, value * factor]),
    );
  }, [nutrients, basis]);

  const basisLabel = nutrientBasis === "ml" ? "mL" : "g";

  return (
    <Stack gap="sm">
      {options.length > 0 && (
        <Picker
          mode={options.length === 1 ? "segmented" : "choose"}
          label="Nutrition basis"
          options={[
            { value: "per100", label: `Per 100 ${basisLabel}` },
            ...options.map(({ label, amount }) => ({
              value: label,
              label:
                options.length === 1 && label === "1 serving"
                  ? "Per 1 serving"
                  : `Per ${label} · ${trimAmount(amount)} ${basisLabel}`,
            })),
          ]}
          value={basis?.label ?? "per100"}
          onValueChange={(next) => {
            if (next) setView(next);
          }}
        />
      )}
      {usda && (
        <Description size="xs">
          {servingGrams != null ? "Linked USDA" : "USDA"} {usda.dataTypeLabel} ·{" "}
          {usda.description} ·{" "}
          <a
            className="text-link underline"
            href={`https://fdc.nal.usda.gov/food-details/${usda.fdcId}/nutrients`}
          >
            FDC {usda.fdcId}
          </a>
        </Description>
      )}
      <NutritionLabel
        estimates={sourceNutritionEstimate(scaled, inferredZeroNutrients)}
        servingLabel={
          basis
            ? `per ${basis.label} (${trimAmount(basis.amount)} ${basisLabel})`
            : `per 100 ${basisLabel}`
        }
      />
    </Stack>
  );
}
