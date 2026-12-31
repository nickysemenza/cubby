import type { WAmount } from "@cubby/recipebridge";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { ingredient as ingredientOperations } from "~/integrations/tanstack-query/generated/domains/ingredient.gen";
import { formatCount } from "~/lib/number-format";
import type { ProductQuoteInput } from "~/lib/unit-mapping-utils";
import {
  averagePricesOf,
  measuredPricesOf,
  productPriceInputs,
} from "~/lib/unit-price-format";

// "250 g flour in cups" / "1.5 cups sugar to g" / "2 tbsp butter as oz"
const CONVERSION_RE =
  /^(\d+(?:[.,]\d+)?)\s*([a-zA-Z]+)\s+(.+?)\s+(?:in|to|as)\s+([a-zA-Z]+)$/i;

export interface ConversionAnswer {
  /** The formatted input amount, e.g. "250 g" */
  input: string;
  ingredientName: string;
  ingredientShortcode: string;
  /** The formatted converted amount, e.g. "2 cups" */
  result: string;
  /** Cost of that amount via the ingredient's price quotes, if priced */
  cost: string | null;
  /** Winning product name when more than one product is linked and a price was used. */
  pricedBy: string | null;
}

export interface ParsedConversionQuery {
  value: number;
  unit: string;
  name: string;
  target: string;
}

const scaleToTarget = (
  amount: WAmount,
  perTarget: number,
  targetUnit: string,
): WAmount => ({
  value: amount.value / perTarget,
  unit: targetUnit,
  ...(amount.upper_value != null
    ? { upper_value: amount.upper_value / perTarget }
    : {}),
});

const isTeaspoonUnit = (unit: string): boolean =>
  /^(?:tsps?|teaspoons?)$/i.test(unit.trim());

/** Keep an explicitly requested unit when `Measure::to_string()` would auto-promote it (e.g. `96 tsp` -> `2 cups`). */
const formatExplicitUnit = (amount: WAmount, unit: string): string => {
  const valueText =
    amount.upper_value != null && amount.upper_value !== amount.value
      ? `${formatCount(amount.value, 2)} - ${formatCount(amount.upper_value, 2)}`
      : formatCount(amount.value, 2);
  return `${valueText} ${unit}`;
};

/**
 * Pure conversion resolver for the command menu. Delegates money out, money
 * in, and zero-nutrient handling to `explainAmountConversion`.
 */
export async function resolveConversionAnswer(
  ingredient: {
    id: string;
    name: string;
    products: readonly ProductQuoteInput[];
  },
  parsed: ParsedConversionQuery,
): Promise<ConversionAnswer | null> {
  const [
    { explainAmountConversion, formatConvertedAmount },
    { isMoneyUnit },
    { getAllUnitMappingsFromProduct },
    { wasm },
  ] = await Promise.all([
    import("~/lib/conversion-explain"),
    import("~/lib/price-mapping-utils"),
    import("~/lib/unit-mapping-utils"),
    import("~/lib/wasm"),
  ]);

  const { products } = ingredient;
  const multipleProducts = products.length > 1;
  const mappings = products.flatMap((product) =>
    getAllUnitMappingsFromProduct(product),
  );
  const hasPricing = products.some(
    (product) =>
      product.price != null ||
      product.measuredPrices.length > 0 ||
      (product.averagePrices?.length ?? 0) > 0,
  );
  if (mappings.length === 0 && !hasPricing) return null;

  const amount = { value: parsed.value, unit: parsed.unit };
  const formatTargetAmount = (converted: WAmount): string =>
    isTeaspoonUnit(parsed.target) && isTeaspoonUnit(converted.unit)
      ? formatExplicitUnit(converted, "tsp")
      : formatConvertedAmount(converted);
  const answer = (
    converted: WAmount,
    cost: string | null,
    supplierName?: string | null,
  ): ConversionAnswer => ({
    input: formatConvertedAmount(amount),
    ingredientName: ingredient.name,
    ingredientShortcode: ingredient.id,
    result: formatTargetAmount(converted),
    cost,
    pricedBy: multipleProducts && supplierName ? supplierName : null,
  });

  try {
    if (isMoneyUnit(parsed.target)) {
      const [explained] = explainAmountConversion(
        mappings,
        products,
        ["money"],
        amount,
      );
      if (!explained?.result) return null;
      const perTarget = wasm.conv_amount_to_kind([], "money", {
        value: 1,
        unit: parsed.target,
      });
      if (!perTarget || perTarget.value <= 0) return null;
      return answer(
        scaleToTarget(explained.result, perTarget.value, parsed.target),
        null,
        explained.productName,
      );
    }

    if (isMoneyUnit(parsed.unit)) {
      // Ask for the typed unit directly so US volume (cups/tbsp/tsp), weight,
      // metric volume, each, and custom units all resolve inside the product's
      // own graph without re-scaling through an empty graph.
      const [explained] = explainAmountConversion(
        mappings,
        products,
        [`other:${parsed.target}`],
        amount,
      );
      if (!explained?.result) return null;
      return answer(explained.result, null, explained.productName);
    }

    const [grams, money] = explainAmountConversion(
      mappings,
      products,
      ["weight", "money"],
      amount,
    );
    const [gramsPerTarget] = explainAmountConversion(
      mappings,
      products,
      ["weight"],
      { value: 1, unit: parsed.target },
    );
    if (
      !grams?.result ||
      !gramsPerTarget?.result ||
      gramsPerTarget.result.value <= 0
    ) {
      return null;
    }
    return answer(
      {
        value: grams.result.value / gramsPerTarget.result.value,
        unit: parsed.target,
      },
      money?.result ? formatConvertedAmount(money.result) : null,
      money?.result ? money.productName : null,
    );
  } catch {
    return null;
  }
}

/**
 * Inline unit answers for the command menu: parses queries shaped like
 * "250 g flour in cups", resolves the ingredient by name, and converts via
 * its linked products' unit-mapping graph (same WASM path recipe costing
 * uses). Returns null whenever the query isn't a conversion or no unit path
 * exists — the menu just behaves like normal search.
 */
export function useConversionAnswer(search: string): ConversionAnswer | null {
  const parsed = useMemo((): ParsedConversionQuery | null => {
    const match = CONVERSION_RE.exec(search.trim());
    if (!match) return null;
    const value = Number(match[1]?.replace(",", "."));
    if (!Number.isFinite(value) || value <= 0) return null;
    return {
      value,
      unit: match[2] ?? "",
      name: match[3] ?? "",
      target: match[4] ?? "",
    };
  }, [search]);

  const { data: ingredient } = useQuery({
    ...ingredientOperations.getByName.queryOptions({
      nameFilter: parsed?.name ?? "",
    }),
    enabled: parsed !== null,
  });

  const { data: conversion } = useQuery({
    queryKey: [
      "command-menu",
      "conversion",
      parsed?.value,
      parsed?.unit,
      parsed?.target,
      ingredient,
    ],
    enabled: parsed !== null && ingredient !== undefined,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async ({ signal }): Promise<ConversionAnswer | null> => {
      if (!parsed || !ingredient) return null;
      const products: ProductQuoteInput[] = ingredient.product.map(
        (product) => ({
          ...product,
          name: product.name,
          packageForm: product.packageForm,
          food: fieldValueOf(product.fields.food) ?? null,
          ...productPriceInputs({
            price: fieldValueOf(product.fields.price) ?? null,
            measuredPrices: measuredPricesOf(product.fields),
            averagePrices: averagePricesOf(product.fields),
          }),
        }),
      );
      const result = await resolveConversionAnswer(
        { id: ingredient.id, name: ingredient.name, products },
        parsed,
      );
      if (signal.aborted) return null;
      return result;
    },
  });

  return conversion ?? null;
}
