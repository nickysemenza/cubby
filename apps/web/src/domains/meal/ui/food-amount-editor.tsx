import type {
  IngredientShortcode,
  MealShortcode,
  ProductShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { MealFoodAmount, MealNutritionFood } from "@cubby/schemas/meal";
import {
  hasKnownEstimate,
  type MeasureEstimate,
  type NutritionProvenance,
} from "@cubby/schemas/nutrition";
import type { ProductNutritionDisplay } from "@cubby/schemas/product-read-fields";
import { Link } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useState } from "react";

import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { formatCount } from "~/lib/number-format";
import { formatEstimate } from "~/lib/nutrition-format";
import {
  buildWeightPresentation,
  resolveQuantityDisplay,
} from "~/lib/quantity-presentation";
import { wasm } from "~/lib/wasm";
import { Picker } from "~/ui/forms/picker";
import { Description } from "~/ui/primitives/description";
import { tryFormatAmount } from "~/ui/primitives/format-amount";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

export type FoodAmountSourceKind =
  | "product"
  | "ingredient"
  | "recipe"
  | "manual";

const BASE_UNIT_SUGGESTIONS = {
  product: ["g", "serving", "oz", "kg", "lb"],
  ingredient: ["g", "serving", "oz", "kg", "lb", "cup", "tbsp", "tsp"],
  recipe: ["g", "serving", "batch", "oz", "kg", "lb"],
  manual: ["g", "oz", "kg", "lb"],
} as const satisfies Record<FoodAmountSourceKind, readonly string[]>;
const NO_SUGGESTED_UNITS: readonly string[] = [];

export function formatFoodAmount(amount: {
  value: number;
  unit: string;
  upperValue?: number;
}): string {
  const formatted = tryFormatAmount(amount);
  return formatted.startsWith("Error formatting amount:")
    ? `${formatCount(amount.value, 2)} ${amount.unit}`
    : formatted;
}

function formatFoodAmountEstimate(
  estimate: Pick<FoodAmountEstimate, "grams" | "weight" | "batchShare">,
): string {
  const parts: string[] = [];
  if (estimate.grams != null) {
    const resolved = resolveQuantityDisplay(
      estimate.grams,
      "g",
      buildWeightPresentation(estimate.grams),
      "auto",
    );
    parts.push(
      `Estimated weight ${resolved.secondary ? `${resolved.primary} (${resolved.secondary})` : resolved.primary}`,
    );
  } else if (hasKnownEstimate(estimate.weight)) {
    parts.push(
      `Estimated weight ${formatEstimate(estimate.weight, "macro", "g")}`,
    );
  }
  if (hasKnownEstimate(estimate.batchShare)) {
    parts.push(`${formatEstimate(estimate.batchShare, "share")} of batch`);
  }
  if (parts.length) return parts.join(" · ");
  return "Current conversion unavailable; this amount can still be saved.";
}

export type FoodAmountEstimate = {
  grams: number | null;
  weight: MeasureEstimate;
  batchShare: MeasureEstimate;
};

function FoodAmountEstimateText({
  amount,
  estimate,
}: {
  amount: MealFoodAmount | null;
  estimate: FoodAmountEstimate | null;
}) {
  if (!amount) return null;
  return (
    <Description size="xs" aria-live="polite">
      {estimate
        ? formatFoodAmountEstimate(estimate)
        : "Current conversion unavailable; this amount can still be saved."}
    </Description>
  );
}

export function FoodAmountReadout({
  amount,
  estimate,
}: {
  amount: MealFoodAmount | null;
  estimate: FoodAmountEstimate;
}) {
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 tabular-nums">
      <span className="text-sm text-foreground">
        {amount ? formatFoodAmount(amount) : "Amount not entered"}
      </span>
      <span className="text-xs text-muted-foreground">
        {amount
          ? formatFoodAmountEstimate(estimate)
          : "Macros entered directly"}
      </span>
    </span>
  );
}

export type FoodNutritionFix =
  | { kind: "batch"; mealId: MealShortcode }
  | { kind: "recipe"; recipeId: RecipeShortcode }
  | { kind: "product"; productId: ProductShortcode }
  | { kind: "ingredient"; ingredientId: IngredientShortcode };

export function nutritionDisplaySource(
  display: ProductNutritionDisplay | null | undefined,
): NutritionProvenance | null {
  if (!display || display.source === "none") return null;
  return {
    source: display.source,
    detail:
      display.source === "label"
        ? display.sourceNote
        : (display.usda?.dataTypeLabel ?? null),
    usda: display.source === "usda" ? (display.usda ?? null) : null,
  };
}

export function foodNutritionSource(provenance: NutritionProvenance) {
  switch (provenance.source) {
    case "label":
      return provenance.detail ? `Label · ${provenance.detail}` : "Label";
    case "usda":
      return ["USDA", provenance.usda?.dataTypeLabel ?? provenance.detail]
        .filter(Boolean)
        .join(" ");
    case "recipe":
      return "Recipe";
    case "manual":
      return "Manual";
  }
}

/** Where to repair a food whose calories are unknown; hand-entered food has no source record. */
export function foodNutritionFix(
  food: MealNutritionFood,
): FoodNutritionFix | null {
  switch (food.sourceKind) {
    case "recipe":
      return food.grams == null
        ? { kind: "batch", mealId: food.sourceMealId }
        : { kind: "recipe", recipeId: food.recipeId };
    case "product":
      return { kind: "product", productId: food.productId };
    case "ingredient":
      return { kind: "ingredient", ingredientId: food.ingredientId };
    case "manual":
      return null;
  }
}

export function FoodNutritionFixLink({ fix }: { fix: FoodNutritionFix }) {
  const className = "text-link underline";
  switch (fix.kind) {
    case "batch":
      return (
        <Link
          className={className}
          to="/meals/$shortcode"
          params={{ shortcode: fix.mealId }}
        >
          Set batch yield
        </Link>
      );
    case "recipe":
      return (
        <Link
          className={className}
          to="/recipes/$shortcode"
          params={{ shortcode: fix.recipeId }}
          search={{ edit: true }}
        >
          Review recipe yield and servings
        </Link>
      );
    case "product":
      return (
        <Link
          className={className}
          to="/products/$shortcode"
          params={{ shortcode: fix.productId }}
        >
          Review serving mappings
        </Link>
      );
    case "ingredient":
      return (
        <Link
          className={className}
          to="/ingredients/$shortcode"
          params={{ shortcode: fix.ingredientId }}
        >
          Review ingredient nutrition
        </Link>
      );
  }
}

export function FoodAmountEditor({
  amount,
  onChange,
  sourceKind,
  suggestedUnits = NO_SUGGESTED_UNITS,
  estimate = null,
  onValidityChange,
  nutritionProvenance,
  nutritionUnavailable,
  nutritionFix,
  label = "Amount",
  required = true,
  id,
}: {
  amount: MealFoodAmount | null;
  onChange: (amount: MealFoodAmount | null) => void;
  sourceKind: FoodAmountSourceKind;
  suggestedUnits?: readonly string[];
  estimate?: FoodAmountEstimate | null;
  onValidityChange?: (valid: boolean) => void;
  nutritionProvenance?: NutritionProvenance | null;
  nutritionUnavailable?: boolean;
  nutritionFix?: FoodNutritionFix;
  label?: string;
  required?: boolean;
  id?: string;
}) {
  const generatedId = useId();
  const fieldId = id ?? generatedId;
  const [valueText, setValueText] = useState(() =>
    amount ? wasm.format_quantity(amount.value) : "",
  );
  const [unit, setUnit] = useState(amount?.unit ?? "g");
  const [focused, setFocused] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const units = useMemo(
    () =>
      [...new Set([...suggestedUnits, ...BASE_UNIT_SUGGESTIONS[sourceKind]])]
        .map((value) => value.trim())
        .filter(Boolean),
    [sourceKind, suggestedUnits],
  );

  useEffect(() => {
    if (focused || invalid) return;
    setValueText(amount ? wasm.format_quantity(amount.value) : "");
    if (amount) setUnit(amount.unit);
  }, [amount, focused, invalid]);

  const parse = (nextValue: string, nextUnit: string) => {
    const trimmedValue = nextValue.trim();
    const trimmedUnit = nextUnit.trim();
    if (!trimmedValue) {
      setInvalid(false);
      onValidityChange?.(!required);
      onChange(null);
      return;
    }
    try {
      const value = wasm.parse_quantity(trimmedValue);
      if (!Number.isFinite(value) || !(value > 0) || !trimmedUnit)
        throw new Error("invalid amount");
      setInvalid(false);
      onValidityChange?.(true);
      onChange({ value, unit: trimmedUnit });
    } catch {
      // SILENT: user is still typing an amount; invalid input is expected
      // mid-edit and is surfaced via the field's own invalid state, not a toast.
      setInvalid(true);
      onValidityChange?.(false);
      onChange(null);
    }
  };

  const commit = () => {
    parse(valueText, unit);
    if (!invalid && valueText.trim()) {
      try {
        setValueText(wasm.format_quantity(wasm.parse_quantity(valueText)));
      }
      // SILENT: reformatting is cosmetic; keep the person's text in place
      // so they can repair it (the invalid state above already flagged it).
      catch {}
    }
  };

  return (
    <Stack gap="xs">
      <Label htmlFor={`${fieldId}-value`}>
        {label}
        {!required ? " (optional)" : ""}
      </Label>
      <Row gap="sm" align="start">
        <Input
          id={`${fieldId}-value`}
          type="text"
          inputMode="text"
          className="h-11 min-w-0 flex-[2] text-right font-mono tabular-nums"
          value={valueText}
          required={required}
          aria-invalid={invalid || undefined}
          placeholder="1"
          onFocus={() => setFocused(true)}
          onChange={(event) => {
            const next = event.target.value;
            setValueText(next);
            parse(next, unit);
          }}
          onBlur={() => {
            setFocused(false);
            commit();
          }}
        />
        <div className="min-w-0 flex-1">
          <Label htmlFor={`${fieldId}-unit`} className="sr-only">
            Unit
          </Label>
          <Picker
            mode="suggest"
            inputId={`${fieldId}-unit`}
            options={units.map((option) => ({ value: option, label: option }))}
            className="h-11 font-mono"
            value={unit}
            required={required || amount != null}
            aria-invalid={(amount != null && !unit.trim()) || undefined}
            placeholder="unit"
            onValueChange={(next) => {
              setUnit(next);
              parse(valueText, next);
            }}
            onBlur={() => parse(valueText, unit)}
          />
        </div>
      </Row>
      <Description size="xs">
        Suggested: {units.join(", ")}. Other units are kept as entered.
      </Description>
      {nutritionProvenance && (
        <Description size="xs">
          Nutrition source ·{" "}
          <ShortcodeProse>
            {foodNutritionSource(nutritionProvenance)}
          </ShortcodeProse>
        </Description>
      )}
      {amount && nutritionUnavailable ? (
        <Description size="xs" aria-live="polite">
          Calories unavailable for this amount. You can still log it.
          {nutritionFix && (
            <>
              {" "}
              <FoodNutritionFixLink fix={nutritionFix} />
            </>
          )}
        </Description>
      ) : (
        <FoodAmountEstimateText amount={amount} estimate={estimate} />
      )}
    </Stack>
  );
}
