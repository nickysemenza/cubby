import type { Amount } from "@cubby/schemas/codec";
import { testShortcode } from "@cubby/schemas/testing";
import {
  manualUnitMapping,
  type UnitMapping,
} from "@cubby/schemas/unitmapping";
import { describe, expect, it } from "vite-plus/test";

import {
  computeRecipeCosting,
  computeRecipeCostingList,
  convertAmountToPrice,
} from "~/lib/recipe-costing";
import {
  calculateTotals,
  costRecipe,
  emptyIngredient,
  each,
  g,
  getName,
  ingredientFromMappings,
  ingredientWith,
  makeEntry,
  makeProduct,
  makeRootRecipe,
  makeSubRecipe,
  makeSubRecipeEntry,
} from "~/lib/recipe-costing.fixtures";

const m = (aVal: number, aUnit: string, bVal: number, bUnit: string) =>
  manualUnitMapping(
    { value: aVal, unit: aUnit },
    { value: bVal, unit: bUnit },
    "test",
  );

it("applies one product to one repeated line and keeps independent meal batches scoped", () => {
  const makePackage = (name: string, price: number, kcal: number) => ({
    ...makeProduct(name, {
      price,
      nutrientsPer100: { "208": kcal },
      mappings: [{ a: each(1), b: g(100) }],
    }),
    id: testShortcode("product", name),
  });
  const light = makePackage("light", 2, 100);
  const rich = makePackage("rich", 7, 350);
  const ingredient = ingredientWith("paste", "Paste", [light, rich]);
  const firstLine = makeEntry("paste", "Paste", [g(100)]);
  const recipe = makeRootRecipe([firstLine, { ...firstLine, id: "repeated" }]);
  const [chosen, available, unlinked] = computeRecipeCostingList(
    [recipe, recipe, recipe],
    { [ingredient.id]: ingredient },
    getName,
    {},
    {
      rootDecisions: [
        { [firstLine.id]: { productId: rich.id } },
        {},
        { [firstLine.id]: { productId: testShortcode("product", "unlinked") } },
      ],
    },
  );

  expect(chosen?.rows[0]?.priceInfo?.price._unsafeUnwrap().value).toBeCloseTo(
    7,
  );
  expect(chosen?.rows[0]?.nutrition.kcal).toMatchObject({
    lower: 350,
    upper: null,
  });
  expect(chosen?.rows[1]?.nutrition.kcal).toEqual(
    available?.rows[1]?.nutrition.kcal,
  );
  expect(chosen?.rows[1]?.priceInfo?.price).toEqual(
    available?.rows[1]?.priceInfo?.price,
  );
  expect(unlinked?.rows[0]?.priceInfo?.price.isErr()).toBe(true);
  expect(unlinked?.rows[0]?.nutrition.kcal.status).toBe("unavailable");
  expect(unlinked?.rows[1]?.nutrition.kcal).toEqual(
    available?.rows[1]?.nutrition.kcal,
  );
});

describe("convertAmountToPrice", () => {
  it.each([
    {
      name: "successfully converts amount to price",
      amount: { value: 1, unit: "Pound" } satisfies Amount,
      mappings: [m(1, "Pound", 2.99, "Dollar")],
      expectedValue: 2.99,
    },
    {
      name: "handles case-insensitive unit names",
      amount: { value: 1, unit: "CUP" } satisfies Amount, // Uppercase vs lowercase
      mappings: [m(1, "cup", 2.99, "dollar")],
      expectedValue: 2.99,
    },
    {
      name: "handles custom unit names",
      amount: { value: 1, unit: "invalid_unit_xyz" } satisfies Amount,
      mappings: [m(1, "invalid_unit_xyz", 2.99, "dollar")],
      expectedValue: 2.99,
    },
  ])("$name", ({ amount, mappings, expectedValue }) => {
    const result = convertAmountToPrice(amount, mappings);

    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;
    expect(result.value.value).toBe(expectedValue);
    expect(result.value.unit).toBe("$");
  });

  it.each([
    {
      name: "handles error when conversion fails",
      amount: { value: 1, unit: "InvalidUnit" } satisfies Amount,
      mappings: [] satisfies UnitMapping[],
      errorContains: "Error converting to money:",
    },
    {
      name: "handles empty mappings array",
      amount: { value: 1, unit: "cup" } satisfies Amount,
      mappings: [] satisfies UnitMapping[], // Empty mappings
      errorContains: "Failed to convert",
    },
    {
      name: "handles incompatible unit mappings",
      amount: { value: 1, unit: "cup" } satisfies Amount,
      // Length units - no path to money
      mappings: [m(1, "meter", 100, "centimeter")],
      errorContains: "Failed to convert",
    },
  ])("$name", ({ amount, mappings, errorContains }) => {
    const result = convertAmountToPrice(amount, mappings);

    expect(result.isErr()).toBe(true);
    if (!result.isErr()) return;
    expect(result.error).toContain(errorContains);
  });
});

describe("calculateTotals", () => {
  const chicken = ingredientFromMappings(
    "ing1",
    "chicken",
    [
      { a: { value: 1, unit: "pound" }, b: { value: 453.59, unit: "gram" } },
      { a: { value: 1, unit: "pound" }, b: { value: 5.99, unit: "dollar" } },
      { a: { value: 100, unit: "g" }, b: { value: 20, unit: "g protein" } },
      { a: { value: 100, unit: "g" }, b: { value: 200, unit: "kcal" } },
    ],
    { "203": 20, "208": 200 },
  );

  it("calculates totals with all data available", () => {
    const rice = ingredientFromMappings(
      "ing2",
      "rice",
      [
        { a: { value: 1, unit: "cup" }, b: { value: 200, unit: "gram" } },
        { a: { value: 1, unit: "cup" }, b: { value: 2.5, unit: "dollar" } },
        { a: { value: 100, unit: "g" }, b: { value: 7, unit: "g protein" } },
        { a: { value: 100, unit: "g" }, b: { value: 130, unit: "kcal" } },
      ],
      { "203": 7, "208": 130 },
    );

    const result = calculateTotals(
      [
        makeEntry("ing1", "chicken", [{ value: 1, unit: "pound" }]),
        makeEntry("ing2", "rice", [{ value: 2, unit: "cup" }]),
      ],
      { ing1: chicken, ing2: rice },
    );

    expect(result.totalIngredients).toBe(2);
    expect(result.price).toBeCloseTo(10.99, 2); // 5.99 + 5.00
    expect(result.weight).toBeCloseTo(853.592, 1); // 1 lb = 453.592 g, + 400
    expect(result.missingByType).toEqual({
      price: [],
      weight: [],
      nutrients: [],
    });
  });

  it("handles completely missing data", () => {
    const result = calculateTotals(
      [
        makeEntry("ing1", "unknown ingredient", [
          { value: 1, unit: "unknownunit" },
        ]),
      ],
      { ing1: emptyIngredient("ing1", "unknown ingredient") },
    );

    expect(result.totalIngredients).toBe(1);
    expect(result.price).toBe(0);
    expect(result.weight).toBe(0);
    expect(result.nutrients["203"] ?? 0).toBe(0);
    expect(result.nutrients["208"] ?? 0).toBe(0);
    // One line, nothing priced: the engine still reports 0 of 1 contributors.
    expect(result.estimates.cost).toEqual({
      status: "unavailable",
      reason: "no_data",
      coverage: { covered: 0, total: 1 },
    });
    expect(result.estimates.nutrition.protein).toEqual({
      status: "unavailable",
      reason: "no_data",
      coverage: { covered: 0, total: 1 },
    });
    expect(result.missingByType).toEqual({
      price: ["unknown ingredient"],
      weight: ["unknown ingredient"],
      nutrients: ["unknown ingredient"],
    });
  });

  it("handles partially missing data", () => {
    const result = calculateTotals(
      [
        makeEntry("ing1", "chicken", [{ value: 1, unit: "pound" }]),
        makeEntry("ing2", "unknown spice", [{ value: 1, unit: "teaspoon" }]),
      ],
      { ing1: chicken, ing2: emptyIngredient("ing2", "unknown spice") },
    );

    expect(result.totalIngredients).toBe(2);
    expect(result.price).toBeCloseTo(5.99, 2); // Only chicken has price
    expect(result.weight).toBeCloseTo(453.592, 1); // 1 lb = 453.592 g
    expect(result.missingByType).toEqual({
      price: ["unknown spice"],
      weight: ["unknown spice"],
      nutrients: ["unknown spice"],
    });
  });

  it("handles missing only specific data types", () => {
    const name = "ingredient with weight only";
    const weightOnly = ingredientFromMappings("ing1", name, [
      { a: { value: 1, unit: "cup" }, b: { value: 240, unit: "gram" } },
    ]);

    const result = calculateTotals(
      [makeEntry("ing1", name, [{ value: 1, unit: "cup" }])],
      { ing1: weightOnly },
    );

    expect(result.totalIngredients).toBe(1);
    expect(result.price).toBe(0);
    expect(result.weight).toBe(240); // Has weight
    expect(result.nutrients["203"] ?? 0).toBe(0);
    expect(result.nutrients["208"] ?? 0).toBe(0);
    expect(result.missingByType).toEqual({
      price: [name],
      weight: [],
      nutrients: [name],
    });
  });

  it("handles error in ingredient processing", () => {
    const name = "problematic ingredient";
    const result = calculateTotals(
      [makeEntry("ing1", name, [])], // empty amounts → processing error
      { ing1: emptyIngredient("ing1", name) },
    );

    expect(result.totalIngredients).toBe(1);
    expect(result.price).toBe(0);
    expect(result.weight).toBe(0);
    expect(result.nutrients["203"] ?? 0).toBe(0);
    expect(result.nutrients["208"] ?? 0).toBe(0);
    expect(result.missingByType).toEqual({
      price: [name],
      weight: [name],
      nutrients: [name],
    });
  });
});

describe("calculateTotals with sub-recipes", () => {
  it("rolls sub-recipe cost + calories into the parent totals, scaled by yield", () => {
    const tomato = ingredientFromMappings(
      "tomato",
      "tomato",
      [
        { a: { value: 1, unit: "cup" }, b: { value: 100, unit: "gram" } },
        { a: { value: 1, unit: "cup" }, b: { value: 1, unit: "dollar" } },
        { a: { value: 100, unit: "g" }, b: { value: 10, unit: "g protein" } },
        { a: { value: 100, unit: "g" }, b: { value: 50, unit: "kcal" } },
      ],
      { "203": 10, "208": 50 },
    );
    const pasta = ingredientFromMappings(
      "pasta",
      "pasta",
      [
        { a: { value: 1, unit: "scoop" }, b: { value: 100, unit: "gram" } },
        { a: { value: 1, unit: "scoop" }, b: { value: 3, unit: "dollar" } },
        { a: { value: 100, unit: "g" }, b: { value: 5, unit: "g protein" } },
        { a: { value: 100, unit: "g" }, b: { value: 100, unit: "kcal" } },
      ],
      { "203": 5, "208": 100 },
    );

    const sauce = makeSubRecipe(
      "sauce",
      "tomato sauce",
      { value: 4, unit: "cup" },
      [makeEntry("tomato", "tomato", [{ value: 4, unit: "cup" }])],
    );

    const result = calculateTotals(
      [
        makeEntry("pasta", "pasta", [{ value: 1, unit: "scoop" }]),
        makeSubRecipeEntry(sauce, [{ value: 2, unit: "cup" }]),
      ],
      { tomato, pasta },
      { sauce },
    );

    expect(result.price).toBeCloseTo(5, 2);
    expect(result.weight).toBeCloseTo(300, 1);
    expect(result.nutrients["203"]).toBeCloseTo(25, 1);
    expect(result.nutrients["208"]).toBeCloseTo(200, 1);
    expect(result.missingByType).toEqual({
      price: [],
      weight: [],
      nutrients: [],
    });
    expect(result.totalIngredients).toBe(2);
  });

  it("marks a partial sub-recipe row missing while preserving numeric totals", () => {
    const tomato = ingredientFromMappings(
      "tomato",
      "tomato",
      [
        { a: { value: 1, unit: "cup" }, b: { value: 100, unit: "gram" } },
        { a: { value: 100, unit: "g" }, b: { value: 50, unit: "kcal" } },
      ],
      { "208": 50 },
    );
    const sauce = makeSubRecipe(
      "sauce",
      "tomato sauce",
      { value: 4, unit: "cup" },
      [makeEntry("tomato", "tomato", [{ value: 4, unit: "cup" }])],
    );
    const row = makeSubRecipeEntry(sauce, [{ value: 2, unit: "cup" }]);

    const costing = costRecipe([row], { tomato }, { sauce });

    expect(costing.totals.price).toBe(0);
    expect(costing.totals.weight).toBeCloseTo(200, 1);
    expect(costing.totals.nutrients["208"]).toBeCloseTo(100, 1);
    expect(costing.totals.missingByType).toEqual({
      price: ["sub-recipe"],
      weight: [],
      nutrients: [],
    });
    expect(costing.rows[0]?.totalsMissing).toEqual({
      price: true,
      weight: false,
      nutrients: false,
    });
    expect(costing.totals.estimates.cost).toEqual({
      status: "unavailable",
      reason: "no_data",
      coverage: { covered: 0, total: 1 },
    });
    expect(costing.totals.estimates.nutrition.kcal).toMatchObject({
      status: "complete",
      lower: 100,
      coverage: { covered: 1, total: 1 },
    });
    expect(costing.totals.diagnostics[0]?.missing).toEqual({
      price: true,
      weight: false,
      nutrients: false,
    });
  });

  it("preserves the costable portion of a sub-recipe and flags its cycle", () => {
    const flour = ingredientFromMappings("flour", "flour", [
      m(1, "cup", 3, "dollar"),
    ]);
    const recipeA = makeSubRecipe("recA", "A", { value: 1, unit: "batch" }, []);
    const recipeB = makeSubRecipe("recB", "B", { value: 1, unit: "batch" }, [
      makeEntry("flour", "flour", [{ value: 1, unit: "cup" }]),
      makeSubRecipeEntry(recipeA, [{ value: 1, unit: "batch" }]),
    ]);
    recipeA.sections[0]!.ingredients.push(
      makeSubRecipeEntry(recipeB, [{ value: 1, unit: "batch" }]),
    );

    const result = computeRecipeCosting(
      [recipeA],
      { [flour.id]: flour },
      getName,
      { [recipeB.id]: recipeB },
    ).get(recipeA.id);

    expect(result?.totals.price).toBeCloseTo(3);
    expect(result?.totals.missingByType.price).toEqual(["sub-recipe"]);
    expect(result?.totals.diagnostics[0]?.missing.price).toBe(true);
  });

  it("flags a yield-less sub-recipe as missing instead of guessing", () => {
    const tomato = ingredientFromMappings(
      "tomato",
      "tomato",
      [m(1, "cup", 3, "dollar"), m(1, "cup", 100, "g")],
      { "208": 50 },
    );
    // No yield → can't scale → treated as unconvertible (missing), contributes $0.
    const sauce = makeSubRecipe("sauce", "tomato sauce", null, [
      makeEntry("tomato", "tomato", [{ value: 1, unit: "cup" }]),
    ]);

    const result = calculateTotals(
      [makeSubRecipeEntry(sauce, [{ value: 2, unit: "cup" }])],
      { tomato },
      { sauce },
    );

    expect(result.diagnostics[0]?.price).toEqual({
      ok: false,
      error: `sub-recipe ${sauce.id} could not be costed`,
    });
    expect(result.price).toBe(0);
    expect(result.weight).toBe(0);
    expect(result.missingByType).toEqual({
      price: ["sub-recipe"],
      weight: ["sub-recipe"],
      nutrients: ["sub-recipe"],
    });
  });
});

describe("calculateTotals with the consumption model", () => {
  const flourMappings = [
    { a: { value: 1, unit: "cup" }, b: { value: 100, unit: "gram" } },
    { a: { value: 100, unit: "g" }, b: { value: 364, unit: "kcal" } },
    { a: { value: 100, unit: "g" }, b: { value: 10, unit: "g protein" } },
    { a: { value: 1, unit: "cup" }, b: { value: 1, unit: "dollar" } },
  ];
  const flour = ingredientFromMappings("flour", "flour", flourMappings);
  const flour2 = ingredientFromMappings("flour2", "flour", flourMappings);
  const oil = ingredientFromMappings("oil", "neutral oil", [
    { a: { value: 100, unit: "g" }, b: { value: 884, unit: "kcal" } },
    { a: { value: 1000, unit: "g" }, b: { value: 5, unit: "dollar" } },
  ]);
  const salt = ingredientFromMappings("salt", "salt", [
    { a: { value: 100, unit: "g" }, b: { value: 38758, unit: "mg sodium" } },
    { a: { value: 100, unit: "g" }, b: { value: 0.1, unit: "dollar" } },
  ]);
  const butter = ingredientFromMappings("butter", "butter", [
    { a: { value: 100, unit: "g" }, b: { value: 717, unit: "kcal" } },
    { a: { value: 100, unit: "g" }, b: { value: 1, unit: "dollar" } },
  ]);
  const parsley = ingredientFromMappings("parsley", "parsley", [
    { a: { value: 100, unit: "g" }, b: { value: 36, unit: "kcal" } },
  ]);
  const soy = ingredientFromMappings("soy", "soy sauce", [
    { a: { value: 100, unit: "g" }, b: { value: 53, unit: "kcal" } },
    { a: { value: 100, unit: "g" }, b: { value: 1, unit: "dollar" } },
  ]);
  const ingMap = { flour, flour2, oil, salt, butter, parsley, soy };

  const flourCup = makeEntry("flour", "flour", [{ value: 1, unit: "cup" }]);
  const fryingOil = makeEntry("oil", "neutral oil", [], "for frying");

  it("unmeasured frying oil: absorbed estimate (15% of batter weight)", () => {
    const r = calculateTotals([flourCup, fryingOil], ingMap);

    expect(r.weight).toBeCloseTo(115, 0);
    expect(r.nutrients["208"]).toBeCloseTo(496.6, 0);
    expect(r.nutrients["203"]).toBeCloseTo(10, 0);
    expect(r.price).toBeCloseTo(1.075, 1);
    expect(r.missingByType).toEqual({ price: [], weight: [], nutrients: [] });
    expect(r.totalIngredients).toBe(2);
    expect(r.estimates.nutrition.kcal).toMatchObject({
      status: "complete",
      lower: 496.6,
      coverage: { covered: 2, total: 2 },
    });
  });

  it("MEASURED frying oil: full cost, absorbed weight/nutrients, excluded from basis", () => {
    const measuredOil = makeEntry(
      "oil",
      "neutral oil",
      [{ value: 100, unit: "g" }],
      "for frying",
    );

    const r = calculateTotals([flourCup, measuredOil], ingMap);

    // Weight: flour 100 + absorbed 15 — NOT 200. The pot's own 100 g never
    // enters the basis either (15 = 0.15 × 100 flour, not 0.15 × 200).
    expect(r.weight).toBeCloseTo(115, 0);
    expect(r.nutrients["208"]).toBeCloseTo(496.6, 0);
    expect(r.price).toBeCloseTo(1.5, 2);
    expect(r.missingByType).toEqual({ price: [], weight: [], nutrients: [] });
  });

  it("frying medium with no resolvable mapping fails gracefully", () => {
    const noMapOil = ingredientFromMappings("oil2", "neutral oil", []); // empty mappings

    const r = calculateTotals(
      [flourCup, makeEntry("oil2", "neutral oil", [], "for frying")],
      { flour, oil2: noMapOil },
    );

    // 100 g flour + ~15 g estimated absorbed oil. The oil has no mappings, but
    // its estimated weight is already in grams, so it resolves via the unit
    // engine's mass identity (no density) and counts toward weight — consistent
    // with a mapped frying medium. Cost/nutrients still can't resolve (no food).
    expect(r.weight).toBeCloseTo(115, 0);
    expect(r.nutrients["208"]).toBeCloseTo(364, 0);
    expect(r.missingByType.nutrients).toContain("neutral oil");
  });

  it("estimate-only recipe has no basis → estimated rows go missing", () => {
    const r = calculateTotals([fryingOil], ingMap);

    expect(r.weight).toBe(0);
    expect(r.missingByType.price).toContain("neutral oil");
    expect(r.missingByType.weight).toContain("neutral oil");
    expect(r.missingByType.nutrients).toContain("neutral oil");
  });

  it("totals are order-independent (estimated rows first vs last)", () => {
    const saltToTaste = makeEntry("salt", "salt", [], "to taste");
    const forward = calculateTotals([flourCup, fryingOil, saltToTaste], ingMap);
    const reversed = calculateTotals(
      [saltToTaste, fryingOil, flourCup],
      ingMap,
    );

    expect(reversed.weight).toBeCloseTo(forward.weight, 5);
    expect(reversed.price).toBeCloseTo(forward.price, 5);
    expect(reversed.nutrients).toEqual(forward.nutrients);
  });

  it("'salt, to taste': 1% of dish weight through salt's own mappings", () => {
    const saltToTaste = makeEntry("salt", "salt", [], "to taste");
    const r = calculateTotals([flourCup, saltToTaste], ingMap);

    expect(r.weight).toBeCloseTo(101, 0);
    expect(r.nutrients["307"]).toBeCloseTo(387.6, 0);
    expect(r.price).toBeCloseTo(1.001, 2);
    expect(r.missingByType.nutrients).toEqual([]);
  });

  it("measured salt is a normal ingredient even with 'to taste'", () => {
    const measuredSalt = makeEntry(
      "salt",
      "salt",
      [{ value: 5, unit: "g" }],
      "to taste",
    );
    const r = calculateTotals([flourCup, measuredSalt], ingMap);

    expect(r.weight).toBeCloseTo(105, 0);
    expect(r.nutrients["307"]).toBeCloseTo(1937.9, 0);
  });

  it("'butter, for the pan': flat 10 g", () => {
    const panButter = makeEntry("butter", "butter", [], "for the pan");
    const r = calculateTotals([flourCup, panButter], ingMap);

    expect(r.weight).toBeCloseTo(110, 0);
    expect(r.nutrients["208"]).toBeCloseTo(364 + 71.7, 0);
    expect(r.price).toBeCloseTo(1.1, 2);
  });

  it("'parsley, for garnish': flat 5 g; unmapped measures still go missing", () => {
    const garnish = makeEntry("parsley", "parsley", [], "for garnish");
    const r = calculateTotals([flourCup, garnish], ingMap);

    expect(r.weight).toBeCloseTo(105, 0);
    expect(r.nutrients["208"]).toBeCloseTo(364 + 1.8, 0);
    // parsley has no price mapping — the flat estimate can't price it.
    expect(r.missingByType.price).toEqual(["parsley"]);
  });

  it("unmeasured 'flour, for dusting': 5% of dish weight", () => {
    const dusting = makeEntry("flour2", "flour", [], "for dusting");
    const r = calculateTotals([flourCup, dusting], ingMap);

    expect(r.weight).toBeCloseTo(105, 0);
    expect(r.nutrients["208"]).toBeCloseTo(364 + 18.2, 0);
  });

  it("measured dredging flour: full cost, 20% retained, excluded from basis", () => {
    const dredge = makeEntry(
      "flour2",
      "flour",
      [{ value: 1, unit: "cup" }],
      "for dredging",
    );
    const r = calculateTotals([flourCup, dredge, fryingOil], ingMap);

    // Basis is the normal flour's 100 g ONLY: the dredge row's retained grams
    // are an estimate and must not feed the fry-oil basis (oil = 15 g, not 19).
    // Weight: 100 + 20 (0.2 × 100) + 15 = 135.
    expect(r.weight).toBeCloseTo(135, 0);
    expect(r.nutrients["208"]).toBeCloseTo(569.4, 0);
    expect(r.price).toBeCloseTo(2.075, 1);
  });

  it("measured marinade (by section name): full cost, 15% retained", () => {
    const soyRow = makeEntry(
      "soy",
      "soy sauce",
      [{ value: 100, unit: "g" }],
      undefined,
      "Marinade",
    );
    const r = calculateTotals([flourCup, soyRow], ingMap);

    expect(r.weight).toBeCloseTo(115, 0);
    expect(r.nutrients["208"]).toBeCloseTo(364 + 7.95, 0);
    expect(r.price).toBeCloseTo(2, 2);
  });

  it("unmeasured marinade row stays missing (no estimable basis)", () => {
    const soyRow = makeEntry("soy", "soy sauce", [], undefined, "Marinade");
    const r = calculateTotals([flourCup, soyRow], ingMap);

    expect(r.weight).toBeCloseTo(100, 0);
    expect(r.missingByType.weight).toContain("soy sauce");
    expect(r.missingByType.price).toContain("soy sauce");
  });

  it("'refried beans' / 'stir-fry sauce' are normal ingredients", () => {
    const beans = ingredientFromMappings("beans", "refried beans", [
      { a: { value: 1, unit: "can" }, b: { value: 400, unit: "gram" } },
    ]);
    const stirfry = ingredientFromMappings("stirfry", "stir-fry sauce", [
      { a: { value: 1, unit: "tbsp" }, b: { value: 15, unit: "gram" } },
    ]);

    const r = calculateTotals(
      [
        makeEntry("beans", "refried beans", [{ value: 1, unit: "can" }]),
        makeEntry("stirfry", "stir-fry sauce", [{ value: 2, unit: "tbsp" }]),
      ],
      { beans, stirfry },
    );

    // Full measured weights — the bare "fried"/"fry" substrings never classify.
    expect(r.weight).toBeCloseTo(430, 0);
  });

  it("estimated rows carry the estimate, keyed off the shared basis", () => {
    const costing = costRecipe([flourCup, fryingOil], ingMap);

    expect([...costing.estimatedRows]).toEqual([["oil", "frying_medium"]]);
    const oilRow = costing.rows.find((r) => r.id === "oil");
    expect(
      oilRow?.priceInfo?.gram.isOk() && oilRow.priceInfo.gram.value.value,
    ).toBeCloseTo(15, 0);
    expect(
      oilRow?.priceInfo?.nutrient.isOk() &&
        oilRow.priceInfo.nutrient.value["208"],
    ).toBeCloseTo(132.6, 0);
    expect(oilRow?.nutrition.kcal).toMatchObject({
      status: "complete",
      lower: 132.6,
    });
    const flourRow = costing.rows.find((r) => r.id === "flour");
    expect(
      flourRow?.priceInfo?.gram.isOk() && flourRow.priceInfo.gram.value.value,
    ).toBeCloseTo(100, 0);
  });

  it("preserves explicit zero nutrients as covered estimates", () => {
    const zeroSodium = ingredientFromMappings(
      "zero",
      "zero sodium food",
      [{ a: { value: 1, unit: "cup" }, b: { value: 100, unit: "g" } }],
      { "307": 0 },
    );
    const source = zeroSodium.product[0]!.food!;
    source.foodInfo.data_type = "sr_legacy_food";
    const costing = costRecipe(
      [makeEntry("zero", "zero sodium food", [{ value: 1, unit: "cup" }])],
      { zero: zeroSodium },
    );

    expect(costing.rows[0]?.nutrition.sodium).toMatchObject({
      status: "complete",
      lower: 0,
      upper: null,
      coverage: {
        covered: 1,
        total: 1,
        alternativesCovered: 1,
        alternativesTotal: 1,
        mean: 0,
      },
    });
    expect(costing.totals.estimates.nutrition.sodium).toEqual(
      costing.rows[0]?.nutrition.sodium,
    );
  });

  it("a MEASURED fry row displays est weight but own cost", () => {
    const measuredOil = makeEntry(
      "oil",
      "neutral oil",
      [{ value: 100, unit: "g" }],
      "for frying",
    );
    const costing = costRecipe([flourCup, measuredOil], ingMap);

    expect(costing.estimatedRows.get("oil")).toBe("frying_medium");
    const oilRow = costing.rows.find((r) => r.id === "oil");
    expect(
      oilRow?.priceInfo?.gram.isOk() && oilRow.priceInfo.gram.value.value,
    ).toBeCloseTo(15, 0);
    expect(
      oilRow?.priceInfo?.price.isOk() && oilRow.priceInfo.price.value.value,
    ).toBeCloseTo(0.5, 2);
  });

  it("baker's percentages: own grams over flour grams", () => {
    const water = ingredientFromMappings("water", "water", [
      { a: { value: 1, unit: "g" }, b: { value: 1, unit: "gram" } },
    ]);
    const root = makeRootRecipe([
      flourCup,
      makeEntry("water", "water", [{ value: 200, unit: "g" }]),
    ]);
    const costing = computeRecipeCosting(
      [root],
      {
        [ingMap.flour.id]: ingMap.flour,
        [water.id]: water,
      },
      getName,
      {},
    ).get(root.id);

    expect(costing?.bakerPct.get("flour")).toBeCloseTo(100, 5);
    expect(costing?.bakerPct.get("water")).toBeCloseTo(200, 5);
  });
});

describe("nutritionSource diagnostic", () => {
  it('reports "label" when the only linked product carries a label nutrition override', () => {
    const heroTortilla = ingredientWith("hero", "hero tortilla", [
      makeProduct("hero", {
        mappings: [
          { a: { value: 1, unit: "each" }, b: { value: 44, unit: "g" } },
        ],
        labelNutrition: {
          servingGrams: 44,
          nutrients: { kcal: 80 },
          source: "Hero package label",
        },
      }),
    ]);
    const r = calculateTotals(
      [makeEntry("hero", "hero tortilla", [{ value: 1, unit: "each" }])],
      { hero: heroTortilla },
    );

    expect(r.diagnostics[0]?.nutritionSource).toBe("label");
    expect(
      r.diagnostics[0]?.nutrient.ok && r.diagnostics[0].nutrient.kcal,
    ).toBeCloseTo(80, 0);
  });

  it('reports "usda" when the only linked product carries USDA food data', () => {
    const usdaItem = ingredientFromMappings(
      "usda-item",
      "usda item",
      [{ a: { value: 1, unit: "each" }, b: { value: 44, unit: "g" } }],
      { "208": 80 },
    );
    const r = calculateTotals(
      [makeEntry("usda-item", "usda item", [{ value: 1, unit: "each" }])],
      { "usda-item": usdaItem },
    );

    expect(r.diagnostics[0]?.nutritionSource).toBe("usda");
  });

  it('reports "none" when no linked product has any nutrition source', () => {
    const noNutrition = ingredientFromMappings("plain", "plain widget", [
      { a: { value: 1, unit: "each" }, b: { value: 5, unit: "dollar" } },
    ]);
    const r = calculateTotals(
      [makeEntry("plain", "plain widget", [{ value: 1, unit: "each" }])],
      { plain: noNutrition },
    );

    expect(r.diagnostics[0]?.nutritionSource).toBe("none");
  });

  it("reports null for a sub-recipe row (no products of its own)", () => {
    const flourForSub = ingredientFromMappings("flour2", "flour", [
      { a: { value: 1, unit: "cup" }, b: { value: 1, unit: "dollar" } },
    ]);
    const sub = makeSubRecipe(
      "sub",
      "sub recipe",
      { value: 1, unit: "batch" },
      [makeEntry("flour2", "flour", [{ value: 1, unit: "cup" }])],
    );
    const r = calculateTotals(
      [makeSubRecipeEntry(sub, [{ value: 1, unit: "batch" }])],
      { flour2: flourForSub },
      { sub },
    );

    expect(r.diagnostics[0]?.nutritionSource).toBeNull();
  });
});
