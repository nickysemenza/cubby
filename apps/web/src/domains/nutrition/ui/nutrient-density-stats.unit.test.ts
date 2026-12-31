import { testShortcode } from "@cubby/schemas/testing";
import { manualUnitMapping } from "@cubby/schemas/unitmapping";
import { buildNutrients } from "@cubby/schemas/usda-food";
import { describe, expect, it } from "vite-plus/test";

import { quoteProducts } from "~/lib/unit-mapping-utils";

import {
  computeNutrientDensityFigures,
  resolveBasisAmountPerEach,
} from "./nutrient-density-stats";

// "1 each = 500 g" — the shape a stored product weight mapping takes in the
// unit graph (same edge resolveServingBasis / ProductNutritionLabel read).
const weightMapping = manualUnitMapping(
  { value: 1, unit: "each" },
  { value: 500, unit: "g" },
);

// "1 each = 750 ml" — the volume analogue for an mL-serving branded food
// whose USDA nutrient record is stated per 100 mL, not per 100 g.
const volumeMapping = manualUnitMapping(
  { value: 1, unit: "each" },
  { value: 750, unit: "ml" },
);

describe("resolveBasisAmountPerEach", () => {
  it("resolves grams-per-each from a stored weight mapping", () => {
    expect(resolveBasisAmountPerEach([weightMapping], "g")).toBe(500);
  });

  it("resolves mL-per-each from a stored volume mapping when the basis is ml", () => {
    expect(resolveBasisAmountPerEach([volumeMapping], "ml")).toBe(750);
  });

  it("returns null when no mapping resolves an each-to-basis edge", () => {
    expect(resolveBasisAmountPerEach([], "g")).toBeNull();
  });

  it("returns null for a mapping that doesn't reach the basis kind (e.g. price only)", () => {
    const priceOnly = manualUnitMapping(
      { value: 1, unit: "each" },
      { value: 5, unit: "dollar" },
    );
    expect(resolveBasisAmountPerEach([priceOnly], "g")).toBeNull();
  });
});

describe("computeNutrientDensityFigures", () => {
  it("computes protein density and cost-per-gram-protein from costPer100Basis", () => {
    const nutrients = buildNutrients({ protein: 30, kcal: 200 });

    // $10 / 500 g = $2 / 100 g; 30 g protein / 100 g => $2 / 30 = $10 / 150 / g protein
    const figures = computeNutrientDensityFigures(nutrients, 10, "g", 2);

    expect(figures.proteinDensity).toBeCloseTo(15);
    expect(figures.costPerGramProtein).toBeCloseTo(10 / 150);
    expect(figures.needsWeightMapping).toBe(false);
  });

  it("reports needsWeightMapping instead of a wrong number when a price exists but costPer100Basis is null", () => {
    const nutrients = buildNutrients({ protein: 30, kcal: 200 });

    const figures = computeNutrientDensityFigures(nutrients, 10, "g", null);

    expect(figures.proteinDensity).toBeCloseTo(15);
    expect(figures.costPerGramProtein).toBeNull();
    expect(figures.needsWeightMapping).toBe(true);
  });

  it("does not report needsWeightMapping when there is no price to convert", () => {
    const nutrients = buildNutrients({ protein: 30, kcal: 200 });

    const figures = computeNutrientDensityFigures(nutrients, null, "g", null);

    expect(figures.costPerGramProtein).toBeNull();
    expect(figures.needsWeightMapping).toBe(false);
  });

  it("honors nutrition-intel's zero-denominator guard when protein is zero", () => {
    const nutrients = buildNutrients({ protein: 0, kcal: 200 });

    const figures = computeNutrientDensityFigures(nutrients, 10, "g", 2);

    expect(figures.costPerGramProtein).toBeNull();
    expect(figures.needsWeightMapping).toBe(false);
  });

  it("returns a null protein density when kcal is absent", () => {
    const nutrients = buildNutrients({ protein: 30 });

    const figures = computeNutrientDensityFigures(nutrients, null, "g", null);

    expect(figures.proteinDensity).toBeNull();
  });

  it("never falls back to a calories-only size when quoteProducts returns null for costPer100Basis", () => {
    const nutrients = buildNutrients({ protein: 10, kcal: 100 });
    const costPer100Basis =
      quoteProducts([
        {
          product: {
            id: testShortcode("product", "PRD-CAL-DENSITY"),
            name: null,
            packageForm: null,
            price: 4,
            unitMappings: [
              manualUnitMapping(
                { value: 1, unit: "each" },
                { value: 200, unit: "kcal" },
              ),
              manualUnitMapping(
                { value: 100, unit: "g" },
                { value: 100, unit: "kcal" },
              ),
            ],
            food: null,
            labelNutrition: null,
            measuredPrices: [],
          },
          amounts: [{ value: 100, unit: "g" }],
        },
      ])[0]?.[0]?.price.value ?? null;

    expect(costPer100Basis).toBeNull();

    const figures = computeNutrientDensityFigures(
      nutrients,
      4,
      "g",
      costPer100Basis,
    );

    expect(figures.costPerGramProtein).toBeNull();
    expect(figures.needsWeightMapping).toBe(true);
  });
});
