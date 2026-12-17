import type { UnitMapping } from "@cubby/schemas/unitmapping";
import type { FoodSummary } from "@cubby/schemas/usda-food";

import { tryFormatAmount } from "~/lib/quantity-presentation-core";
import { safeConvertAmount, toWAmount } from "~/lib/recipe-costing";
import { unitMappingsFromFood } from "~/lib/unit-mapping-utils";
import { unitKindOrNull } from "~/lib/wasm";

/** Compare the same quantity against both graphs, using their canonical units. */
export function productConversionDifferences(
  savedMappings: UnitMapping[],
  effectiveMappings: UnitMapping[],
  food: FoodSummary | null,
) {
  if (!food || savedMappings.length === 0) return [];
  const usdaMappings = unitMappingsFromFood(food);

  const differences = savedMappings.flatMap(({ a, b }) => {
    const kindA = unitKindOrNull(a.unit);
    const kindB = unitKindOrNull(b.unit);
    const [from, to, sourceKind, targetKind] =
      kindA === "weight" || (kindA === "volume" && kindB !== "weight")
        ? [b, a, kindB, kindA]
        : [a, b, kindA, kindB];
    if (
      (targetKind !== "weight" && targetKind !== "volume") ||
      (sourceKind && sourceKind !== "volume") ||
      /^(each|whole|ea)$/i.test(from.unit.trim()) ||
      from.value <= 0 ||
      to.value <= 0
    ) {
      return [];
    }

    const saved = safeConvertAmount(toWAmount(to), [], targetKind);
    const effective = safeConvertAmount(
      toWAmount(from),
      effectiveMappings,
      targetKind,
    );
    const usda = safeConvertAmount(toWAmount(from), usdaMappings, targetKind);
    if (saved.isErr() || effective.isErr() || usda.isErr()) return [];
    const matches = (a: number, b: number) =>
      Math.abs(a - b) <= Math.max(0.001, Math.abs(a) * 1e-6);
    const agreesWithSaved = (amount: typeof saved.value) =>
      matches(saved.value.value, amount.value) &&
      matches(
        saved.value.upper_value ?? saved.value.value,
        amount.upper_value ?? amount.value,
      );
    if (!agreesWithSaved(effective.value) || agreesWithSaved(usda.value)) {
      return [];
    }

    const savedText = tryFormatAmount(saved.value);
    const usdaText = tryFormatAmount(usda.value);
    if (savedText === usdaText) return [];
    const quantity = tryFormatAmount(from);
    return [
      {
        key: JSON.stringify([quantity, savedText, usdaText]),
        quantity,
        saved: savedText,
        usda: usdaText,
      },
    ];
  });
  return [
    ...new Map(
      differences.map((difference) => [difference.key, difference]),
    ).values(),
  ];
}
