import type { ProductNutritionDisplay } from "@cubby/schemas/product-read-fields";
import type { UnitMapping } from "@cubby/schemas/unitmapping";
import type {
  FoodPortion,
  NutrientsPer100,
  NutrientKey,
} from "@cubby/schemas/usda-food";
import { useMemo, useState } from "react";

import { sourceNutritionEstimate, trimAmount } from "~/lib/nutrition-format";
import { safeConvertAmount } from "~/lib/recipe-costing";
import { usdaNutrientBasis } from "~/lib/unit-mapping-utils";
import { Picker } from "~/ui/forms/picker";
import { Description } from "~/ui/primitives/description";
import { Stack } from "~/ui/surfaces/stack";

import { NutritionLabel } from "./nutrition-label";

/** A gram-based package label takes precedence over serving conversions and USDA portions. */
const resolveServingBasis = (
  mappings: UnitMapping[],
  portions: readonly FoodPortion[],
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
  if (basis === "g") {
    const portion = portions.find((p) => p.gram_weight > 0);
    if (portion) {
      return {
        label: `${portion.amount} ${portion.modifier ?? "portion"}`,
        amount: portion.gram_weight,
      };
    }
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
  portions,
  servingGrams,
  usda,
  inferredZeroNutrients = [],
}: {
  nutrients: NutrientsPer100;
  mappings: UnitMapping[];
  portions: readonly FoodPortion[];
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
  const basis = useMemo(
    () => resolveServingBasis(mappings, portions, nutrientBasis, servingGrams),
    [mappings, portions, nutrientBasis, servingGrams],
  );
  const [view, setView] = useState<"per100" | "serving">("per100");

  const scaled = useMemo(() => {
    if (!basis) return nutrients;
    const factor = basis.amount / 100;
    return Object.fromEntries(
      Object.entries(nutrients).map(([code, value]) => [code, value * factor]),
    );
  }, [nutrients, basis]);

  const showServing = view === "serving" && basis !== null;
  const basisLabel = nutrientBasis === "ml" ? "mL" : "g";

  return (
    <Stack gap="sm">
      {basis && (
        <Picker
          mode="segmented"
          label="Nutrition basis"
          options={[
            { value: "per100", label: `Per 100 ${basisLabel}` },
            { value: "serving", label: `Per ${basis.label}` },
          ]}
          value={view}
          onValueChange={(next) => {
            if (next === "per100" || next === "serving") setView(next);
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
        estimates={sourceNutritionEstimate(
          showServing && basis ? scaled : nutrients,
          inferredZeroNutrients,
        )}
        servingLabel={
          showServing && basis
            ? `per ${basis.label} (${trimAmount(basis.amount)} ${basisLabel})`
            : `per 100 ${basisLabel}`
        }
      />
    </Stack>
  );
}
