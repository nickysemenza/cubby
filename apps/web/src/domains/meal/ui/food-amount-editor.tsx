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
import { formatCount, formatServingSize } from "~/lib/number-format";
import { formatEstimate } from "~/lib/nutrition-format";
import {
  buildWeightPresentation,
  resolveQuantityDisplay,
} from "~/lib/quantity-presentation";
import {
  servingBasisUnit,
  toWFoodInput,
  unitMappingsFromFood,
  usdaServing,
} from "~/lib/unit-mapping-utils";
import { wasm } from "~/lib/wasm";
import { Picker } from "~/ui/forms/picker";
import { Description } from "~/ui/primitives/description";
import { tryFormatAmount } from "~/ui/primitives/format-amount";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { mealEstimateText } from "./meal-measurement";

export type FoodAmountSourceKind =
  | "product"
  | "ingredient"
  | "recipe"
  | "manual"
  | "usda";

const BASE_UNIT_SUGGESTIONS = {
  product: ["g", "serving", "oz", "kg", "lb"],
  ingredient: ["g", "serving", "oz", "kg", "lb", "cup", "tbsp", "tsp"],
  recipe: ["g", "serving", "batch", "oz", "kg", "lb"],
  manual: ["g", "oz", "kg", "lb"],
  usda: [],
} as const satisfies Record<FoodAmountSourceKind, readonly string[]>;
const NO_SUGGESTED_UNITS: readonly string[] = [];

export function foodAmountUnits(
  mappings: ReadonlyArray<{ a: { unit: string }; b: { unit: string } }>,
): string[] {
  const nutrientUnit = /^(g|mg|ug|µg|mcg|iu|kj)\s+\S/i;
  return [
    ...new Set(
      mappings
        .flatMap((mapping) => [mapping.a.unit, mapping.b.unit])
        .filter(
          (unit) =>
            unit !== "dollar" && unit !== "kcal" && !nutrientUnit.test(unit),
        ),
    ),
  ];
}

export function productFoodDefault(
  lastConfirmedAmount: MealFoodAmount | undefined,
  mappings: Parameters<typeof usdaServing>[0],
  food: Parameters<typeof servingBasisUnit>[0],
): MealFoodAmount {
  if (lastConfirmedAmount) return lastConfirmedAmount;
  const serving = usdaServing(mappings);
  if (serving && serving.value > 0) return { value: 1, unit: "serving" };
  return { value: 100, unit: servingBasisUnit(food) };
}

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
      `Estimated weight ${mealEstimateText(estimate.weight, "macro", "g").text}`,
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
  food,
  estimate = null,
  calories,
  onValidityChange,
  nutritionProvenance,
  nutritionUnavailable,
  nutritionFix,
  label = "Amount",
  required = true,
  id,
}: {
  amount: MealFoodAmount | null;
  onChange: (amount: MealFoodAmount | null, portion?: MealFoodAmount) => void;
  sourceKind: FoodAmountSourceKind;
  suggestedUnits?: readonly string[];
  food?: Parameters<typeof toWFoodInput>[0] | null;
  estimate?: FoodAmountEstimate | null;
  calories?: MeasureEstimate;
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
  const directUsda = sourceKind === "usda";
  const basis = directUsda ? servingBasisUnit(food) : null;
  // The editor keeps the portion count while the draft stores its resolved amount.
  const portions = useMemo(() => {
    const options = food ? wasm.food_portion_options(toWFoodInput(food)) : [];
    const resolved = new Map(
      options.map(({ label, grams }) => [
        `${label} · ${formatServingSize(grams)}`,
        { label, value: grams, unit: "g" },
      ]),
    );
    const serving = basis && food && usdaServing(unitMappingsFromFood(food));
    if (serving && serving.unit === basis && serving.value > 0) {
      resolved.set(
        `serving · ${formatServingSize(serving.value, serving.unit)}`,
        {
          label: "serving",
          value: serving.value,
          unit: serving.unit,
        },
      );
    }
    return resolved;
  }, [basis, food]);
  const units = useMemo(
    () =>
      [...new Set([...suggestedUnits, ...BASE_UNIT_SUGGESTIONS[sourceKind]])]
        .map((value) => value.trim())
        .filter(Boolean),
    [sourceKind, suggestedUnits],
  );

  useEffect(() => {
    if (focused || invalid) return;
    if (amount && portions.get(unit)?.unit === amount.unit) return;
    setValueText(amount ? wasm.format_quantity(amount.value) : "");
    if (amount) setUnit(amount.unit);
  }, [amount, focused, invalid, portions, unit]);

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
      const count = wasm.parse_quantity(trimmedValue);
      const portion = portions.get(trimmedUnit);
      const value = portion ? count * portion.value : count;
      if (
        !Number.isFinite(value) ||
        !(value > 0) ||
        !trimmedUnit ||
        (basis && (portion?.unit ?? trimmedUnit) !== basis)
      )
        throw new Error("invalid amount");
      setInvalid(false);
      onValidityChange?.(true);
      const resolved = { value, unit: portion?.unit ?? trimmedUnit };
      if (directUsda && portion) {
        onChange(resolved, { value: count, unit: portion.label });
      } else {
        onChange(resolved);
      }
    } catch {
      // SILENT: user is still typing an amount; invalid input is expected
      // mid-edit and is surfaced via the field's own invalid state, not a toast.
      setInvalid(true);
      onValidityChange?.(false);
      onChange(null);
    }
  };

  const changeUnit = (next: string) => {
    let nextValue = valueText;
    if (portions.has(next) && !portions.has(unit)) nextValue = "1";
    if (basis === next && portions.has(unit) && amount)
      nextValue = String(amount.value);
    setUnit(next);
    setValueText(nextValue);
    parse(nextValue, next);
  };
  const unitOptions = [...portions.keys(), ...(basis ? [basis] : units)].map(
    (option) => ({ value: option, label: option }),
  );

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
          className="h-11 min-w-0 flex-1 text-right font-mono tabular-nums"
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
          onBlur={() => setFocused(false)}
        />
        <div className="min-w-0 flex-[2]">
          <Label htmlFor={`${fieldId}-unit`} className="sr-only">
            Unit
          </Label>
          {directUsda ? (
            <Picker
              mode="choose"
              inputId={`${fieldId}-unit`}
              label="Unit"
              options={unitOptions}
              value={unit}
              onValueChange={(next) => {
                if (next) changeUnit(next);
              }}
            />
          ) : (
            <Picker
              mode="suggest"
              inputId={`${fieldId}-unit`}
              options={unitOptions}
              className="h-11 font-mono"
              value={unit}
              required={required || amount != null}
              aria-invalid={(amount != null && !unit.trim()) || undefined}
              placeholder="unit"
              onValueChange={changeUnit}
            />
          )}
        </div>
      </Row>
      {directUsda ? (
        amount &&
        portions.has(unit) && (
          <Description size="xs" aria-live="polite">
            {formatFoodAmount(amount)}
          </Description>
        )
      ) : (
        <Description size="xs">
          {portions.has(unit)
            ? `USDA · ${unit}`
            : `Suggested: ${units.join(", ")}. Other units are kept as entered.`}
        </Description>
      )}
      {calories && hasKnownEstimate(calories) && (
        <Description size="xs" aria-live="polite">
          {mealEstimateText(calories, "kcal", "kcal").text}
        </Description>
      )}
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
