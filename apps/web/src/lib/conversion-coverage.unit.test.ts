import type { Amount } from "@cubby/schemas/codec";
import type { ProductMeasuredPrice } from "@cubby/schemas/product-fields";
import { testShortcode } from "@cubby/schemas/testing";
import { manualUnitMapping } from "@cubby/schemas/unitmapping";
import { describe, expect, it } from "vite-plus/test";

import {
  BASE_KINDS,
  conversionCoverage,
  gradedKinds,
  ingredientConversionCoverage,
  productConversionCoverage,
  USDA_KINDS,
} from "./conversion-coverage";

const map = (a: Amount, b: Amount) => manualUnitMapping(a, b, "test");

// weight↔volume (density), weight↔calories, weight↔money — enough edges that the
// graph can reach the other base-kind pairs by chaining through grams.
const density = () => map({ value: 1, unit: "cup" }, { value: 240, unit: "g" });
const calories = () =>
  map({ value: 100, unit: "g" }, { value: 80, unit: "kcal" });
const price = () => map({ value: 100, unit: "g" }, { value: 5, unit: "$" });

describe("conversionCoverage tiers", () => {
  it("no mappings → none, for both universes", () => {
    expect(conversionCoverage([], BASE_KINDS).tier).toBe("none");
    expect(conversionCoverage([], USDA_KINDS).tier).toBe("none");
  });

  it("4-kind: full weight↔volume↔money↔calories → complete", () => {
    const cov = conversionCoverage(
      [density(), calories(), price()],
      BASE_KINDS,
    );
    expect(cov.tier).toBe("complete");
  });

  it("no price → 4-kind 'good' but 3-kind USDA 'complete' (the price-exclusion win)", () => {
    const mappings = [density(), calories()];
    expect(conversionCoverage(mappings, BASE_KINDS).tier).toBe("good");
    expect(conversionCoverage(mappings, USDA_KINDS).tier).toBe("complete");
  });

  it("only weight↔calories → 4-kind 'partial', 3-kind USDA 'good'", () => {
    const mappings = [calories()];
    expect(conversionCoverage(mappings, BASE_KINDS).tier).toBe("partial");
    expect(conversionCoverage(mappings, USDA_KINDS).tier).toBe("good");
  });
});

describe("gradedKinds (N/A opt-out)", () => {
  it("no opt-outs → all four base kinds", () => {
    expect(gradedKinds()).toEqual([...BASE_KINDS]);
    expect(gradedKinds(null)).toEqual([...BASE_KINDS]);
    expect(gradedKinds([])).toEqual([...BASE_KINDS]);
  });

  it("subtracts the marked-N/A kinds (preserving BASE_KINDS order)", () => {
    expect(gradedKinds(["volume"])).toEqual(["weight", "money", "calories"]);
    expect(gradedKinds(["volume", "calories"])).toEqual(["weight", "money"]);
  });

  it("volume N/A lets a weight↔money↔calories item read 'complete'", () => {
    // A whole-lemon-style item: price + grams + calories, but no volume. Graded
    // over all four it's 'good' (volume unreachable); with volume N/A it's
    // 'complete' — exactly the fix that drops it off the gap worklist.
    const mappings = [price(), calories()];
    expect(conversionCoverage(mappings, BASE_KINDS).tier).toBe("good");
    expect(conversionCoverage(mappings, gradedKinds(["volume"])).tier).toBe(
      "complete",
    );
  });
});

const measuredLb = (price: number): ProductMeasuredPrice => ({
  price,
  amount: { value: 1, unit: "lb" },
  basis: "paid",
  id: null,
  seller: null,
  seenOn: null,
  estimated: false,
  receiptCount: 2,
});

describe("productConversionCoverage and ingredientConversionCoverage with measured prices", () => {
  it("recognizes money coverage for a by-weight-only product without emitting a money mapping", () => {
    const product = {
      id: testShortcode("product", "PRD-WEIGH"),
      name: null,
      packageForm: null,
      unitMappings: [
        { a: { value: 1, unit: "cup" }, b: { value: 240, unit: "g" } },
        { a: { value: 100, unit: "g" }, b: { value: 80, unit: "kcal" } },
      ],
      food: null,
      labelNutrition: null,
      price: null,
      measuredPrices: [measuredLb(6.99)],
    };
    const cov = productConversionCoverage(product, BASE_KINDS);
    expect(cov.tier).toBe("complete");
    expect(cov.covered.has("money")).toBe(true);
    expect(cov.pairs).toContainEqual({
      from: "weight",
      to: "money",
      success: true,
    });
    expect(cov.pairs).toContainEqual({
      from: "volume",
      to: "money",
      success: true,
    });
    expect(cov.pairs).toContainEqual({
      from: "money",
      to: "calories",
      success: true,
    });
  });

  it("never pools one product's weight mapping with another product's per-each price", () => {
    const weightedUnpriced = {
      id: testShortcode("product", "PRD-W1"),
      name: null,
      packageForm: null,
      unitMappings: [
        { a: { value: 1, unit: "each" }, b: { value: 500, unit: "g" } },
      ],
      food: null,
      labelNutrition: null,
      price: null,
      measuredPrices: [],
    };
    const pricedUnweighted = {
      id: testShortcode("product", "PRD-P1"),
      name: null,
      packageForm: null,
      unitMappings: [],
      food: null,
      labelNutrition: null,
      price: 5,
      measuredPrices: [],
    };
    const cov = ingredientConversionCoverage(
      [weightedUnpriced, pricedUnweighted],
      BASE_KINDS,
    );
    expect(cov.covered.has("money")).toBe(false);
    expect(cov.tier).toBe("none");
  });

  it("rejects physical/money pairs when the quote engine refuses a calories-only size or negative price", () => {
    const caloriesOnly = {
      id: testShortcode("product", "PRD-CAL-ONLY"),
      name: null,
      packageForm: null,
      unitMappings: [
        { a: { value: 1, unit: "each" }, b: { value: 200, unit: "kcal" } },
        { a: { value: 100, unit: "g" }, b: { value: 100, unit: "kcal" } },
      ],
      food: null,
      labelNutrition: null,
      price: 4,
      measuredPrices: [],
    };
    const cov = productConversionCoverage(caloriesOnly, BASE_KINDS);
    expect(cov.pairs).toContainEqual({
      from: "weight",
      to: "money",
      success: false,
    });
    expect(cov.pairs).toContainEqual({
      from: "money",
      to: "calories",
      success: true,
    });
    const reversed = productConversionCoverage(caloriesOnly, [
      "money",
      "weight",
    ]);
    expect(reversed.covered.has("money")).toBe(false);
    expect(reversed.pairs).toContainEqual({
      from: "weight",
      to: "money",
      success: false,
    });

    const negativePrice = {
      id: testShortcode("product", "PRD-NEG-PRICE"),
      name: null,
      packageForm: null,
      unitMappings: [
        { a: { value: 1, unit: "each" }, b: { value: 100, unit: "g" } },
        { a: { value: 100, unit: "g" }, b: { value: 100, unit: "kcal" } },
      ],
      food: null,
      labelNutrition: null,
      price: -2,
      measuredPrices: [],
    };
    const negCov = productConversionCoverage(negativePrice, BASE_KINDS);
    expect(negCov.covered.has("money")).toBe(false);
    expect(negCov.pairs).toContainEqual({
      from: "weight",
      to: "money",
      success: false,
    });
    expect(negCov.pairs).toContainEqual({
      from: "money",
      to: "calories",
      success: false,
    });
  });

  it("allows money-out at $0 while rejecting money-in (including money->calories) for free and possibly-free products", () => {
    const free = {
      id: testShortcode("product", "PRD-FREE-COV"),
      name: null,
      packageForm: null,
      unitMappings: [
        { a: { value: 1, unit: "each" }, b: { value: 100, unit: "g" } },
        { a: { value: 100, unit: "g" }, b: { value: 100, unit: "kcal" } },
      ],
      food: null,
      labelNutrition: null,
      price: 0,
      measuredPrices: [],
    };
    const freeCov = productConversionCoverage(free, BASE_KINDS);
    expect(freeCov.pairs).toContainEqual({
      from: "weight",
      to: "money",
      success: true,
    });
    expect(freeCov.pairs).toContainEqual({
      from: "money",
      to: "calories",
      success: false,
    });

    const maybeFree = {
      id: testShortcode("product", "PRD-MAYBE-FREE-COV"),
      name: null,
      packageForm: null,
      unitMappings: [
        {
          a: { value: 1, unit: "kg" },
          b: { value: 0, upperValue: 4, unit: "dollar" },
        },
        { a: { value: 100, unit: "g" }, b: { value: 100, unit: "kcal" } },
      ],
      food: null,
      labelNutrition: null,
      price: null,
      measuredPrices: [],
    };
    const maybeFreeCov = productConversionCoverage(maybeFree, BASE_KINDS);
    expect(maybeFreeCov.pairs).toContainEqual({
      from: "weight",
      to: "money",
      success: true,
    });
    expect(maybeFreeCov.pairs).toContainEqual({
      from: "money",
      to: "calories",
      success: false,
    });
  });

  it("honors packageForm so a bagged '1 Each' product does not inherit loose-whole money coverage", () => {
    const onionFood = {
      fdc_id: 170000,
      legacyFoodInfo: null,
      foodInfo: {
        data_type: "sr_legacy_food" as const,
        description: "Onions, raw",
      },
      nutritionInfo: { nutrientSummary: [], nutrientsPer100: { "208": 40 } },
      portionInfoRaw: [{ amount: 1, modifier: "medium", gram_weight: 110 }],
      brandedFoodInfo: null,
    };
    const baseProduct = {
      id: testShortcode("product", "PRD-ONION-BAG"),
      name: "Synthetic Yellow Onion, 1 Each",
      unitMappings: [],
      food: onionFood,
      labelNutrition: null,
      price: 2,
      measuredPrices: [],
    };
    const bagged = productConversionCoverage(
      { ...baseProduct, packageForm: "bag" },
      BASE_KINDS,
    );
    expect(bagged.pairs).toContainEqual({
      from: "weight",
      to: "money",
      success: false,
    });
    const loose = productConversionCoverage(
      { ...baseProduct, packageForm: null },
      BASE_KINDS,
    );
    expect(loose.pairs).toContainEqual({
      from: "weight",
      to: "money",
      success: true,
    });
  });
});
