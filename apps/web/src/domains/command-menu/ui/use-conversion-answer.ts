import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { ingredient as ingredientOperations } from "~/integrations/tanstack-query/generated/domains/ingredient.gen";
import { averagePricesOf, measuredPricesOf } from "~/lib/unit-price-format";

// "250 g flour in cups" / "1.5 cups sugar to g" / "2 tbsp butter as oz"
const CONVERSION_RE =
  /^(\d+(?:[.,]\d+)?)\s*([a-zA-Z]+)\s+(.+?)\s+(?:in|to|as)\s+([a-zA-Z]+)$/i;

interface ConversionAnswer {
  /** The formatted input amount, e.g. "250 g" */
  input: string;
  ingredientName: string;
  ingredientShortcode: string;
  /** The formatted converted amount, e.g. "2 cups" */
  result: string;
  /** Cost of that amount via the ingredient's price mappings, if priced */
  cost: string | null;
}

/**
 * Inline unit answers for the command menu: parses queries shaped like
 * "250 g flour in cups", resolves the ingredient by name, and converts via
 * its linked products' unit-mapping graph (same WASM path recipe costing
 * uses). Returns null whenever the query isn't a conversion or no unit path
 * exists — the menu just behaves like normal search.
 */
export function useConversionAnswer(search: string): ConversionAnswer | null {
  const parsed = useMemo(() => {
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
      const [{ getIngredientMappings, priceProductAmounts }, { wasm }] =
        await Promise.all([
          import("~/lib/unit-mapping-utils"),
          import("~/lib/wasm"),
        ]);
      if (signal.aborted) return null;
      const products = ingredient.product.map((product) => ({
        ...product,
        food: fieldValueOf(product.fields.food) ?? null,
        price: fieldValueOf(product.fields.price) ?? null,
        measuredPrices: measuredPricesOf(product.fields),
        averagePrices: averagePricesOf(product.fields),
      }));
      const mappings = getIngredientMappings({ product: products });
      const hasMeasuredPrices = products.some(
        (product) =>
          product.measuredPrices.length > 0 ||
          (product.averagePrices?.length ?? 0) > 0,
      );
      if (mappings.length === 0 && !hasMeasuredPrices) return null;

      const amount = { value: parsed.value, unit: parsed.unit };
      try {
        // Both sides canonicalize to grams (standard units natively, custom
        // units like "cup" via the mapping graph); the ratio is the answer.
        const grams = wasm.conv_amount_to_kind(mappings, "weight", amount);
        const gramsPerTarget = wasm.conv_amount_to_kind(mappings, "weight", {
          value: 1,
          unit: parsed.target,
        });
        if (!grams || !gramsPerTarget || gramsPerTarget.value <= 0) {
          return null;
        }
        const converted = {
          value: grams.value / gramsPerTarget.value,
          unit: parsed.target,
        };

        // Price each product in isolation via `price_product_amounts` so
        // measured prices apply and two products' prices are never pooled.
        let bestDollars: number | null = null;
        for (const product of products) {
          try {
            const [dollars] = priceProductAmounts(product, [amount]);
            if (
              dollars != null &&
              (bestDollars === null || dollars < bestDollars)
            ) {
              bestDollars = dollars;
            }
          } catch {
            // SILENT: WASM probe — pricing is optional on this inline answer.
          }
        }
        const cost =
          bestDollars != null
            ? wasm.format_amount({ value: bestDollars, unit: "dollar" })
            : null;

        return {
          input: wasm.format_amount(amount),
          ingredientName: ingredient.name,
          ingredientShortcode: ingredient.id,
          result: wasm.format_amount(converted),
          cost,
        };
      } catch {
        // No weight path between these units for this ingredient.
        return null;
      }
    },
  });

  return conversion ?? null;
}
import { fieldValueOf } from "@cubby/schemas/field-envelope";
