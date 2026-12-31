import type { AmountKind } from "@cubby/recipebridge";
import { testShortcode } from "@cubby/schemas/testing";
import { manualUnitMapping } from "@cubby/schemas/unitmapping";
import type { FoodSummary } from "@cubby/schemas/usda-food";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeAll, expect, it } from "vite-plus/test";

beforeAll(() => {
  if (globalThis.ResizeObserver === undefined) {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

import { productConversionCoverage } from "~/lib/conversion-coverage";
import {
  explainAmountConversion,
  formatConvertedAmount,
} from "~/lib/conversion-explain";
import {
  getAllUnitMappingsFromProduct,
  type ProductQuoteInput,
} from "~/lib/unit-mapping-utils";

import { ConversionDialog } from "./conversion-dialog";
import { UnitCoveragePanel } from "./unit-coverage-panel";
import { UnitMappingDisplay } from "./unit-mapping-display";
import { UnitMappingGraph } from "./unit-mapping-graph";

it("recalculates zero and clears old results and paths for an incomplete amount", () => {
  render(
    <ConversionDialog
      mappings={[
        manualUnitMapping({ value: 1, unit: "cup" }, { value: 200, unit: "g" }),
      ]}
      kinds={["weight"]}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const dialog = screen.getByRole("dialog");
  const results = within(dialog).getByRole("heading", {
    name: "Conversion Results",
  }).parentElement!;
  expect(within(results).getByText(/200\s*g/)).toBeTruthy();
  expect(results.textContent).toContain("→");

  const value = within(dialog).getByLabelText("Amount Value");
  const unit = within(dialog).getByLabelText("Amount Unit");
  fireEvent.change(value, { target: { value: "0" } });
  fireEvent.blur(value);
  expect(within(results).getByText(/^0\s*g$/)).toBeTruthy();

  fireEvent.change(value, { target: { value: "" } });
  fireEvent.blur(value);
  expect(
    within(dialog).queryByRole("heading", { name: "Conversion Results" }),
  ).toBeNull();
  expect(dialog.textContent).not.toContain("→");

  fireEvent.change(value, { target: { value: "1" } });
  fireEvent.blur(value);
  expect(
    within(dialog).getByRole("heading", { name: "Conversion Results" }),
  ).toBeTruthy();
  fireEvent.change(unit, { target: { value: "  " } });
  expect(
    within(dialog).queryByRole("heading", { name: "Conversion Results" }),
  ).toBeNull();
  expect(dialog.textContent).not.toContain("→");
});

it("uses the restricted coverage kinds for the row markers", () => {
  render(
    <ConversionDialog
      mappings={[
        manualUnitMapping({ value: 1, unit: "cup" }, { value: 200, unit: "g" }),
      ]}
      kinds={["weight"]}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const table = screen.getByRole("table");
  expect(within(table).getByText("Weight: no conversion")).toBeTruthy();
  expect(within(table).queryByText("Weight: convertible")).toBeNull();
});

it("keeps custom mass-prefixed units and hides recognized nutrient links by default", () => {
  const mappings = [
    manualUnitMapping(
      { value: 1, unit: "each" },
      { value: 40, unit: "g sample" },
    ),
    manualUnitMapping(
      { value: 1, unit: "each" },
      { value: 20, unit: "kcal fat" },
    ),
  ];
  const { rerender } = render(<UnitMappingGraph mappings={mappings} />);
  fireEvent.click(
    screen.getByRole("button", { name: "Conversion connections" }),
  );
  expect(screen.getByText("each ↔ g sample")).toBeTruthy();
  expect(screen.queryByText("each ↔ kcal fat")).toBeNull();
  rerender(<UnitMappingGraph mappings={mappings} includeNutrients />);
  expect(screen.getByText("each ↔ kcal fat")).toBeTruthy();
});

const each = { value: 1, unit: "each" };
const perEach = (price: number, count = 1) => ({
  unit: "each",
  price,
  count,
  estimated: false,
});
const syntheticProduct = (
  id: string,
  overrides: Partial<ProductQuoteInput>,
): ProductQuoteInput => ({
  id: testShortcode("product", id),
  name: `Synthetic ${id}`,
  packageForm: null,
  unitMappings: [manualUnitMapping(each, { value: 120, unit: "g" })],
  food: null,
  labelNutrition: null,
  price: null,
  measuredPrices: [],
  averagePrices: [],
  ...overrides,
});

const syntheticUsdaFood = (
  nutrientsPer100: Record<string, number>,
): FoodSummary => ({
  fdc_id: 900001,
  legacyFoodInfo: null,
  foodInfo: { data_type: "sr_legacy_food", description: "Synthetic Food" },
  nutritionInfo: { nutrientSummary: [], nutrientsPer100 },
  portionInfoRaw: [],
  brandedFoodInfo: null,
});

/** Converted value for each kind, or null, exactly as the dialog resolves it. */
const convert = (
  products: readonly ProductQuoteInput[],
  value: number,
  unit: string,
  kinds: readonly AmountKind[],
) =>
  explainAmountConversion(
    products.flatMap(getAllUnitMappingsFromProduct),
    products,
    kinds,
    { value, unit },
  ).map((entry) => entry.result?.value ?? null);

// $2 and $6 quotes: the scalar price is the latest $6, the average is $4.
const quoted = syntheticProduct("PRD-QUOTED", {
  price: 6,
  averagePrices: [perEach(4, 2)],
});

it.each([
  ["empty average groups", []],
  [
    "an average that cannot reach weight",
    [{ unit: "bunch", price: 3, count: 1, estimated: false }],
  ],
])("prices from a stored per-pound mapping with %s", (_, averagePrices) => {
  const stored = syntheticProduct("PRD-STORED", {
    unitMappings: [
      manualUnitMapping({ value: 1, unit: "lb" }, { value: 4, unit: "dollar" }),
    ],
    averagePrices,
  });
  expect(convert([stored], 1, "oz", ["money"])[0]).toBeCloseTo(0.25, 5);
  expect(convert([stored], 4, "dollar", ["weight"])[0]).toBeCloseTo(453.59, 1);
});

it("keeps nutrition for a linked food, from a weight and from money", () => {
  const nourished = syntheticProduct("PRD-FOOD", {
    averagePrices: [perEach(4)],
    labelNutrition: {
      servingGrams: 100,
      nutrients: { kcal: 80, protein: 10 },
      source: null,
    },
  });
  const kinds: AmountKind[] = ["calories", "nutrient:g protein"];
  expect(convert([nourished], 120, "g", kinds)).toEqual([96, 12]);
  const [calories, protein] = convert([nourished], 4, "dollar", kinds);
  expect(calories).toBeCloseTo(96, 2);
  expect(protein).toBeCloseTo(12, 2);
});

it("chains physical mappings across linked products", () => {
  const can = syntheticProduct("PRD-CAN", {
    unitMappings: [
      manualUnitMapping({ value: 1, unit: "can" }, { value: 2, unit: "cup" }),
    ],
  });
  const dense = syntheticProduct("PRD-DENSE", {
    unitMappings: [
      manualUnitMapping({ value: 1, unit: "cup" }, { value: 120, unit: "g" }),
    ],
  });
  expect(convert([can, dense], 1, "can", ["weight"])).toEqual([240]);
});

it("inverts the averaged price, in dollars or cents", () => {
  expect(convert([quoted], 120, "g", ["money"])).toEqual([4]);
  expect(convert([quoted], 4, "dollar", ["weight", "money"])).toEqual([120, 4]);
  expect(convert([quoted], 400, "cents", ["weight", "money"])).toEqual([
    120, 4,
  ]);
});

it("prices a product that only has measured prices", () => {
  const measured = syntheticProduct("PRD-MEASURED", {
    unitMappings: [
      manualUnitMapping({ value: 1, unit: "cup" }, { value: 8, unit: "oz" }),
    ],
    measuredPrices: [
      {
        price: 4,
        amount: { value: 1, unit: "lb" },
        basis: "saved",
        id: testShortcode("price", "PRC-MEASURED"),
        seller: null,
        seenOn: "2026-04-01",
        estimated: false,
        receiptCount: null,
      },
    ],
  });
  expect(convert([measured], 1, "cup", ["money"])[0]).toBeCloseTo(2, 5);
  const [grams, ml] = convert([measured], 2, "dollar", ["weight", "volume"]);
  expect(grams).toBeCloseTo(226.8, 1);
  expect(ml).toBeCloseTo(236.59, 1);
});

it("uses the cheapest linked product for each target", () => {
  const expensive = syntheticProduct("PRD-EXPENSIVE", {
    unitMappings: [
      manualUnitMapping(each, { value: 120, unit: "g" }),
      manualUnitMapping(each, { value: 1, unit: "cup" }),
    ],
    averagePrices: [perEach(10)],
  });
  const both = [expensive, quoted];
  expect(convert(both, 120, "g", ["money"])).toEqual([4]);
  expect(convert(both, 4, "dollar", ["weight"])).toEqual([120]);
  // Only the expensive product knows its volume.
  expect(convert(both, 1, "cup", ["money"])).toEqual([10]);
  expect(convert(both, 10, "dollar", ["volume"])[0]).toBeCloseTo(236.59, 1);
});

it("has no money conversion for an unpriced product", () => {
  const unpriced = syntheticProduct("PRD-UNPRICED", {});
  expect(convert([unpriced], 1, "each", ["weight", "money"])).toEqual([
    120,
    null,
  ]);
  expect(convert([unpriced], 4, "dollar", ["weight"])).toEqual([null]);
});

it("uses the current price for old evidence without average groups", () => {
  const old = syntheticProduct("PRD-OLD", { price: 6, averagePrices: null });
  expect(convert([old], 120, "g", ["money"])).toEqual([6]);
  expect(convert([old], 4, "dollar", ["weight"])).toEqual([80]);
});

it("cannot convert money when the cheapest average is $0", () => {
  const free = syntheticProduct("PRD-FREE", { averagePrices: [perEach(0)] });
  const both = [free, quoted];
  expect(convert(both, 120, "g", ["money"])).toEqual([0]);
  expect(convert(both, 4, "dollar", ["weight"])).toEqual([null]);
});

it("shows averaged prices for products passed through UnitMappingDisplay", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <UnitMappingDisplay
        mappings={getAllUnitMappingsFromProduct(quoted)}
        products={[quoted]}
        kinds={["weight", "money"]}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const dialog = screen.getByRole("dialog");
  const enter = (value: string, unit: string) => {
    const amountValue = within(dialog).getByLabelText("Amount Value");
    fireEvent.change(amountValue, { target: { value } });
    fireEvent.blur(amountValue);
    fireEvent.change(within(dialog).getByLabelText("Amount Unit"), {
      target: { value: unit },
    });
    return within(dialog).getByRole("heading", { name: "Conversion Results" })
      .parentElement!;
  };
  expect(within(enter("120", "g")).getByText("$4")).toBeTruthy();
  expect(within(enter("4", "dollar")).getByText("120 g")).toBeTruthy();
});

const openAndEnter = (
  dialog: HTMLElement,
  value: string,
  unit: string,
): HTMLElement => {
  const amountValue = within(dialog).getByLabelText("Amount Value");
  fireEvent.change(amountValue, { target: { value } });
  fireEvent.blur(amountValue);
  fireEvent.change(within(dialog).getByLabelText("Amount Unit"), {
    target: { value: unit },
  });
  return within(dialog).getByRole("heading", { name: "Conversion Results" })
    .parentElement!;
};

it("prices 100 kcal to dollars through a label and through USDA", () => {
  const labelled = syntheticProduct("PRD-LABEL-KCAL", {
    unitMappings: [manualUnitMapping(each, { value: 200, unit: "g" })],
    averagePrices: [perEach(4, 1)],
    labelNutrition: {
      servingGrams: 100,
      nutrients: { kcal: 100 },
      source: null,
    },
  });
  const [labelMoney] = explainAmountConversion(
    getAllUnitMappingsFromProduct(labelled),
    [labelled],
    ["money"],
    { value: 100, unit: "kcal" },
  );
  expect(labelMoney?.result?.value).toBeCloseTo(2, 5);
  expect(labelMoney?.path?.length).toBeGreaterThan(0);

  const usda = syntheticProduct("PRD-USDA-KCAL", {
    unitMappings: [manualUnitMapping(each, { value: 200, unit: "g" })],
    averagePrices: [perEach(4, 1)],
    food: syntheticUsdaFood({ "208": 50 }),
  });
  const [usdaMoney] = explainAmountConversion(
    getAllUnitMappingsFromProduct(usda),
    [usda],
    ["money"],
    { value: 100, unit: "kcal" },
  );
  expect(usdaMoney?.result?.value).toBeCloseTo(4, 5);
  expect(usdaMoney?.path?.length).toBeGreaterThan(0);
});

it("round-trips $6 to the exact amount that costs $6", () => {
  const oat = syntheticProduct("PRD-ROUNDTRIP", {
    unitMappings: [
      manualUnitMapping(each, { value: 200, unit: "g" }),
      manualUnitMapping({ value: 1, unit: "cup" }, { value: 100, unit: "g" }),
    ],
    averagePrices: [perEach(4, 2)],
    labelNutrition: {
      servingGrams: 100,
      nutrients: { kcal: 50 },
      source: null,
    },
  });
  const mappings = getAllUnitMappingsFromProduct(oat);
  const bought = explainAmountConversion(
    mappings,
    [oat],
    ["weight", "volume", "calories"],
    { value: 6, unit: "dollar" },
  );
  for (const entry of bought) {
    expect(entry.result).toBeDefined();
    const [back] = explainAmountConversion(mappings, [oat], ["money"], {
      value: entry.result!.value,
      unit: entry.result!.unit,
    });
    expect(back?.result?.value).toBeCloseTo(6, 5);
  }
});

it("chooses the cheaper of $2/100 g and $4/100 g both ways and names the supplier", () => {
  const cheap = syntheticProduct("PRD-CHEAP-OATS", {
    name: "Budget Oats",
    unitMappings: [manualUnitMapping(each, { value: 100, unit: "g" })],
    averagePrices: [perEach(2, 2)],
  });
  const dear = syntheticProduct("PRD-DEAR-OATS", {
    name: "Artisan Oats",
    unitMappings: [
      manualUnitMapping(each, { value: 100, unit: "g" }),
      manualUnitMapping({ value: 1, unit: "cup" }, { value: 100, unit: "g" }),
    ],
    averagePrices: [perEach(4, 1)],
  });
  const both = [dear, cheap];
  const mappings = both.flatMap(getAllUnitMappingsFromProduct);

  const [moneyOut] = explainAmountConversion(mappings, both, ["money"], {
    value: 100,
    unit: "g",
  });
  expect(moneyOut?.result?.value).toBe(2);
  expect(moneyOut?.productName).toBe("Budget Oats");

  const [weightIn, volumeIn] = explainAmountConversion(
    mappings,
    both,
    ["weight", "volume"],
    { value: 6, unit: "dollar" },
  );
  expect(weightIn?.result?.value).toBe(300);
  expect(weightIn?.productName).toBe("Budget Oats");
  expect(volumeIn?.productName).toBe("Artisan Oats");

  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConversionDialog
        mappings={mappings}
        products={both}
        kinds={["weight", "money"]}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const dialog = screen.getByRole("dialog");
  const outResults = openAndEnter(dialog, "100", "g");
  expect(outResults.textContent).toContain("$2");
  expect(outResults.textContent).toContain("Budget Oats");
  expect(outResults.textContent).toContain("Average of 2 prices");

  const inResults = openAndEnter(dialog, "6", "dollar");
  expect(inResults.textContent).toContain("300 g");
  expect(inResults.textContent).toContain("Budget Oats");
});

it("gives no answer for an unsized product and never borrows a sibling's size", () => {
  const unsized = syntheticProduct("PRD-UNSIZED", {
    name: "Unsized Item",
    unitMappings: [],
    averagePrices: [perEach(1, 1)],
  });
  const sized = syntheticProduct("PRD-SIZED", {
    name: "Sized Item",
    unitMappings: [manualUnitMapping(each, { value: 500, unit: "g" })],
    averagePrices: [perEach(10, 1)],
  });
  expect(convert([unsized], 500, "g", ["money"])).toEqual([null]);
  expect(convert([unsized], 10, "dollar", ["weight"])).toEqual([null]);

  const both = [unsized, sized];
  expect(convert(both, 500, "g", ["money"])).toEqual([10]);
  expect(convert(both, 10, "dollar", ["weight"])).toEqual([500]);
});

it("shows ranges as ranges in both directions", () => {
  const ranged = syntheticProduct("PRD-RANGED", {
    unitMappings: [
      manualUnitMapping(
        { value: 1, unit: "kg" },
        { value: 2, upperValue: 4, unit: "dollar" },
      ),
    ],
    averagePrices: [],
  });
  const mappings = getAllUnitMappingsFromProduct(ranged);
  const [moneyOut] = explainAmountConversion(mappings, [ranged], ["money"], {
    value: 1,
    unit: "kg",
  });
  expect(moneyOut?.result).toMatchObject({ value: 2, upper_value: 4 });

  const [weightIn] = explainAmountConversion(mappings, [ranged], ["weight"], {
    value: 8,
    unit: "dollar",
  });
  expect(weightIn?.result).toMatchObject({
    value: 2000,
    upper_value: 4000,
    unit: "g",
  });

  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConversionDialog
        mappings={mappings}
        product={ranged}
        kinds={["weight", "money"]}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const dialog = screen.getByRole("dialog");
  const outResults = openAndEnter(dialog, "1", "kg");
  expect(outResults.textContent).toMatch(/\$2\s*[-–]\s*\$?4/);
  const inResults = openAndEnter(dialog, "8", "dollar");
  expect(inResults.textContent).toMatch(/2000\s*[-–]\s*4000\s*g/);
});

it("explains free and possibly-free prices in plain words instead of Not convertible", () => {
  const free = syntheticProduct("PRD-FREE-MSG", {
    averagePrices: [perEach(0, 1)],
  });
  const maybeFree = syntheticProduct("PRD-MAYBE-FREE", {
    unitMappings: [
      manualUnitMapping(
        { value: 1, unit: "kg" },
        { value: 0, upperValue: 4, unit: "dollar" },
      ),
    ],
    averagePrices: [],
  });

  const [freeWeight] = explainAmountConversion(
    getAllUnitMappingsFromProduct(free),
    [free],
    ["weight"],
    { value: 6, unit: "dollar" },
  );
  expect(freeWeight?.result).toBeUndefined();
  expect(freeWeight?.unavailableReason).toBe("Free, so any amount costs $0");

  const [maybeWeight] = explainAmountConversion(
    getAllUnitMappingsFromProduct(maybeFree),
    [maybeFree],
    ["weight"],
    { value: 6, unit: "dollar" },
  );
  expect(maybeWeight?.result).toBeUndefined();
  expect(maybeWeight?.unavailableReason).toBe(
    "May be free, so there's no single amount",
  );

  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConversionDialog
        mappings={getAllUnitMappingsFromProduct(free)}
        product={free}
        kinds={["weight", "money"]}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const dialog = screen.getByRole("dialog");
  const results = openAndEnter(dialog, "6", "dollar");
  expect(results.textContent).toContain("Free, so any amount costs $0");
  expect(results.textContent).not.toContain("Not convertible");
});

it("keeps 0 for a zero-calorie food on money in using that product's own nutrition", () => {
  const zeroCal = syntheticProduct("PRD-ZERO-KCAL", {
    unitMappings: [manualUnitMapping(each, { value: 200, unit: "g" })],
    averagePrices: [perEach(4, 1)],
    labelNutrition: {
      servingGrams: 100,
      nutrients: { kcal: 0, protein: 0 },
      source: null,
    },
  });
  const [weight, calories, protein] = explainAmountConversion(
    getAllUnitMappingsFromProduct(zeroCal),
    [zeroCal],
    ["weight", "calories", "nutrient:g protein"],
    { value: 6, unit: "dollar" },
  );
  expect(weight?.result?.value).toBeCloseTo(300, 5);
  expect(calories?.result).toEqual({ value: 0, unit: "kcal" });
  expect(protein?.result).toEqual({ value: 0, unit: "g protein" });

  // A sibling with calories must not lend nutrition to an unlabelled cheaper product.
  const unlabelledCheap = syntheticProduct("PRD-UNLABELLED", {
    unitMappings: [manualUnitMapping(each, { value: 200, unit: "g" })],
    averagePrices: [perEach(1, 1)],
  });
  const [calOnly] = explainAmountConversion(
    [unlabelledCheap, zeroCal].flatMap(getAllUnitMappingsFromProduct),
    [unlabelledCheap, zeroCal],
    ["calories"],
    { value: 6, unit: "dollar" },
  );
  expect(calOnly?.result).toBeUndefined();
});

it("shows conversion steps and average breakdown for single and multi-group averages", () => {
  const multiGroup = syntheticProduct("PRD-AVG-GROUPS", {
    unitMappings: [manualUnitMapping(each, { value: 1, unit: "lb" })],
    averagePrices: [
      { unit: "lb", price: 5, count: 2, estimated: false },
      { unit: "each", price: 3, count: 1, estimated: false },
    ],
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConversionDialog
        mappings={getAllUnitMappingsFromProduct(multiGroup)}
        product={multiGroup}
        kinds={["weight", "money"]}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const dialog = screen.getByRole("dialog");

  const outResults = openAndEnter(dialog, "1", "lb");
  expect(outResults.textContent).toContain("→ $");
  expect(outResults.textContent).not.toContain("cent");
  expect(outResults.textContent).toContain(
    "Average of 3 prices (2 per lb, 1 per each)",
  );

  const inResults = openAndEnter(dialog, "6", "dollar");
  expect(inResults.textContent).toContain("$ ×");
  expect(inResults.textContent).not.toContain("cent");
  expect(inResults.textContent).toContain(
    "Average of 3 prices (2 per lb, 1 per each)",
  );
});

it("formats money steps in dollars instead of cents in both directions", () => {
  const pkg = syntheticProduct("PRD-DOLLAR-STEPS", {
    unitMappings: [manualUnitMapping(each, { value: 200, unit: "g" })],
    averagePrices: [perEach(4, 1)],
  });
  const mappings = getAllUnitMappingsFromProduct(pkg);

  const [eachOut] = explainAmountConversion(mappings, [pkg], ["money"], each);
  expect(eachOut?.pathText).toBe("each ×4→ $");

  const [eachIn] = explainAmountConversion(mappings, [pkg], ["other:each"], {
    value: 4,
    unit: "dollar",
  });
  expect(eachIn?.pathText).toBe("$ ×0.25→ each");

  const [gramOut] = explainAmountConversion(mappings, [pkg], ["money"], {
    value: 100,
    unit: "g",
  });
  expect(gramOut?.pathText).toBe("g ×0.005→ each ×4→ $");

  const [gramIn] = explainAmountConversion(mappings, [pkg], ["weight"], {
    value: 4,
    unit: "dollar",
  });
  expect(gramIn?.pathText).toBe("$ ×0.25→ each ×200→ g");
});

it("hides the synthetic valuation row while keeping genuine stored money rows in panel and dialog", async () => {
  const withStoredMoney = syntheticProduct("PRD-VALUATION-FILTER", {
    price: 9,
    unitMappings: [
      manualUnitMapping(each, { value: 120, unit: "g" }),
      manualUnitMapping({ value: 1, unit: "lb" }, { value: 5, unit: "dollar" }),
    ],
    averagePrices: [perEach(4, 2)],
  });
  const mappings = getAllUnitMappingsFromProduct(withStoredMoney);
  // Sanity: Rust still emits the synthetic valuation edge for valuation callers.
  expect(mappings.some((m) => m.source === "price")).toBe(true);

  const coverage = productConversionCoverage(
    withStoredMoney,
    undefined,
    mappings,
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <UnitCoveragePanel
        mappings={mappings}
        coverage={coverage}
        product={withStoredMoney}
        defaultGraphOpen
      />
    </QueryClientProvider>,
  );

  // Product page conversion panel table hides "1 each = $9 (Price)" but keeps "1 lb = $5".
  const panelTable = screen.getByRole("table");
  expect(panelTable.textContent).not.toContain("$9");
  expect(panelTable.textContent).toContain("$5");

  // Product page conversion panel graph hides "each ↔ dollar" valuation edge, keeps "lb ↔ dollar".
  fireEvent.click(
    await screen.findByRole("button", { name: "Conversion connections" }),
  );
  expect(screen.queryByText("each ↔ dollar")).toBeNull();
  expect(screen.getByText("lb ↔ dollar")).toBeTruthy();

  // Open the dialog and verify its table and graph apply the same filter.
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const dialog = screen.getByRole("dialog");
  const dialogTable = within(dialog).getByRole("table");
  expect(dialogTable.textContent).not.toContain("$9");
  expect(dialogTable.textContent).toContain("$5");
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Conversion connections" }),
  );
  expect(within(dialog).queryByText("each ↔ dollar")).toBeNull();
  expect(within(dialog).getByText("lb ↔ dollar")).toBeTruthy();
});

it("keeps a genuinely stored 1 each = $5 row whose source is 'price'", async () => {
  const productId = testShortcode("product", "PRD-STORED-PRICE-SRC");
  const persistedRow = {
    a: { value: 1, unit: "each" },
    b: { value: 5, unit: "dollar" },
    source: "price",
    sourceMetadata: { type: "product" as const, productId },
  };
  const product = syntheticProduct("PRD-STORED-PRICE-SRC", {
    id: productId,
    price: 9,
    unitMappings: [persistedRow],
    averagePrices: [],
  });
  const mappings = getAllUnitMappingsFromProduct(product);

  render(
    <QueryClientProvider client={new QueryClient()}>
      <UnitCoveragePanel
        mappings={mappings}
        coverage={productConversionCoverage(product, undefined, mappings)}
        product={product}
        defaultGraphOpen
      />
    </QueryClientProvider>,
  );

  const table = screen.getByRole("table");
  expect(table.textContent).toContain("$5");
  expect(table.textContent).not.toContain("$9");

  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const dialog = screen.getByRole("dialog");
  const dialogTable = within(dialog).getByRole("table");
  expect(dialogTable.textContent).toContain("$5");
  expect(dialogTable.textContent).not.toContain("$9");
  expect(dialog.textContent).not.toContain("No mappings yet");
});

it("shows both ends for a possibly-free $0-$4/kg range and hides misleading ranged paths", () => {
  const maybeFree = syntheticProduct("PRD-RANGE-ZERO", {
    unitMappings: [
      manualUnitMapping(
        { value: 1, unit: "kg" },
        { value: 0, upperValue: 4, unit: "dollar" },
      ),
    ],
    averagePrices: [],
  });
  const mappings = getAllUnitMappingsFromProduct(maybeFree);
  const [explained] = explainAmountConversion(
    mappings,
    [maybeFree],
    ["money"],
    {
      value: 1,
      unit: "kg",
    },
  );
  expect(explained?.result).toMatchObject({ value: 0, upper_value: 4 });
  expect(explained?.path).toBeUndefined();

  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConversionDialog
        mappings={mappings}
        product={maybeFree}
        kinds={["weight", "money"]}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const dialog = screen.getByRole("dialog");
  const results = openAndEnter(dialog, "1", "kg");
  expect(results.textContent).toContain("$0 - $4");
  expect(results.textContent).not.toContain("×0→");
});

it("replays every rendered conversion path to the rendered answer across g, cup, tbsp, each, cents, dollars, and $2.99/454 g", () => {
  const replayText = (
    startValue: number,
    renderedPath: string,
    resultUnit: string,
  ): string => {
    const factors = [...renderedPath.matchAll(/×([0-9.eE+-]+)→/g)].map((m) =>
      Number(m[1]),
    );
    expect(factors.length).toBeGreaterThan(0);
    const replayedValue = factors.reduce((acc, f) => acc * f, startValue);
    return formatConvertedAmount({ value: replayedValue, unit: resultUnit });
  };

  const flour = syntheticProduct("PRD-REPLAY", {
    unitMappings: [
      manualUnitMapping(each, { value: 1, unit: "cup" }),
      manualUnitMapping({ value: 1, unit: "cup" }, { value: 100, unit: "g" }),
    ],
    averagePrices: [perEach(4, 1)],
  });
  const flourMappings = getAllUnitMappingsFromProduct(flour);

  // Money out across g, cup, tbsp, each
  for (const input of [
    { value: 100, unit: "g" },
    { value: 1, unit: "cup" },
    { value: 2, unit: "tbsp" },
    { value: 1, unit: "each" },
  ]) {
    const [money] = explainAmountConversion(
      flourMappings,
      [flour],
      ["money"],
      input,
    );
    expect(money?.result).toBeDefined();
    expect(money?.pathText).toBeDefined();
    expect(money!.pathText!.startsWith(`${input.unit} `)).toBe(true);
    expect(replayText(input.value, money!.pathText!, money!.result!.unit)).toBe(
      formatConvertedAmount(money!.result!),
    );
  }

  // Money in across dollars and cents to g, cup, tbsp, each
  for (const input of [
    { value: 8, unit: "dollar" },
    { value: 800, unit: "cents" },
  ]) {
    const results = explainAmountConversion(
      flourMappings,
      [flour],
      ["weight", "other:cup", "other:tbsp", "other:each"],
      input,
    );
    for (const entry of results) {
      expect(entry.result).toBeDefined();
      expect(entry.pathText).toBeDefined();
      expect(replayText(input.value, entry.pathText!, entry.result!.unit)).toBe(
        formatConvertedAmount(entry.result!),
      );
    }
  }

  // 454 g package averaging $2.99: $8 -> 1214.72 g needs 5 sig figs (0.33445),
  // not 4 (0.3344 -> 1214.54 g). Parse the rendered dialog DOM directly.
  const oats = syntheticProduct("PRD-299-454G", {
    unitMappings: [manualUnitMapping(each, { value: 454, unit: "g" })],
    averagePrices: [perEach(2.99, 2)],
  });
  const oatMappings = getAllUnitMappingsFromProduct(oats);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConversionDialog
        mappings={oatMappings}
        product={oats}
        kinds={["weight", "money"]}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const dialog = screen.getByRole("dialog");
  const results = openAndEnter(dialog, "8", "dollar");
  const weightRow = within(results)
    .getByText("Weight")
    .closest("div.border-b")!;
  const renderedAnswer = weightRow
    .querySelector("span.tabular-nums")
    ?.textContent?.trim();
  const renderedPath = weightRow
    .querySelector("div.font-mono")
    ?.textContent?.trim();
  expect(renderedAnswer).toBe("1214.72 g");
  expect(renderedPath).toBe("$ ×0.33445→ each ×454→ g");
  expect(replayText(8, renderedPath!, "g")).toBe(renderedAnswer);
});

it("drops steps for any ranged price ($100-$100.01/kg) including money-in and zero input, while keeping steps for a ranged input at a single rate", () => {
  const tightRange = syntheticProduct("PRD-TIGHT-RANGE", {
    unitMappings: [
      manualUnitMapping(
        { value: 1, unit: "kg" },
        { value: 100, upperValue: 100.01, unit: "dollar" },
      ),
    ],
    averagePrices: [],
  });
  const rangeMappings = getAllUnitMappingsFromProduct(tightRange);

  const [outOne] = explainAmountConversion(
    rangeMappings,
    [tightRange],
    ["money"],
    { value: 1, unit: "kg" },
  );
  expect(outOne?.result).toMatchObject({ value: 100, upper_value: 100.01 });
  expect(outOne?.path).toBeUndefined();
  expect(outOne?.pathText).toBeUndefined();

  const [outZero] = explainAmountConversion(
    rangeMappings,
    [tightRange],
    ["money"],
    { value: 0, unit: "kg" },
  );
  expect(outZero?.result).toMatchObject({ value: 0 });
  expect(outZero?.path).toBeUndefined();
  expect(outZero?.pathText).toBeUndefined();

  const [inHundred] = explainAmountConversion(
    rangeMappings,
    [tightRange],
    ["weight"],
    { value: 100, unit: "dollar" },
  );
  expect(inHundred?.result).toBeDefined();
  expect(inHundred?.path).toBeUndefined();
  expect(inHundred?.pathText).toBeUndefined();

  // A ranged input at a single rate keeps its verified steps.
  const singleRate = syntheticProduct("PRD-SINGLE-RATE", {
    unitMappings: [
      manualUnitMapping(each, { value: 1, unit: "cup" }),
      manualUnitMapping({ value: 1, unit: "cup" }, { value: 100, unit: "g" }),
    ],
    averagePrices: [perEach(4, 1)],
  });
  const [rangedInputOut] = explainAmountConversion(
    getAllUnitMappingsFromProduct(singleRate),
    [singleRate],
    ["money"],
    { value: 1, upperValue: 2, unit: "cup" },
  );
  expect(rangedInputOut?.result).toMatchObject({ value: 4, upper_value: 8 });
  expect(rangedInputOut?.pathText).toContain("cup ×48→ tsp");
});

it("shows sub-cent positive prices with precision ($0.004, $0 - $0.004) while keeping real $0 as $0 in the dialog", () => {
  const fourPerKg = syntheticProduct("PRD-4-PER-KG", {
    unitMappings: [manualUnitMapping(each, { value: 1, unit: "kg" })],
    averagePrices: [perEach(4, 1)],
  });
  const zeroToFourPerKg = syntheticProduct("PRD-0-4-PER-KG", {
    unitMappings: [
      manualUnitMapping(
        { value: 1, unit: "kg" },
        { value: 0, upperValue: 4, unit: "dollar" },
      ),
    ],
    averagePrices: [],
  });
  const freePerKg = syntheticProduct("PRD-FREE-KG", {
    unitMappings: [manualUnitMapping(each, { value: 1, unit: "kg" })],
    averagePrices: [perEach(0, 1)],
  });

  const { unmount } = render(
    <QueryClientProvider client={new QueryClient()}>
      <ConversionDialog
        mappings={getAllUnitMappingsFromProduct(fourPerKg)}
        product={fourPerKg}
        kinds={["weight", "money"]}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  let dialog = screen.getByRole("dialog");
  let results = openAndEnter(dialog, "1", "g");
  expect(results.textContent).toContain("$0.004");
  unmount();

  const rangeRender = render(
    <QueryClientProvider client={new QueryClient()}>
      <ConversionDialog
        mappings={getAllUnitMappingsFromProduct(zeroToFourPerKg)}
        product={zeroToFourPerKg}
        kinds={["weight", "money"]}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  dialog = screen.getByRole("dialog");
  results = openAndEnter(dialog, "1", "g");
  expect(results.textContent).toContain("$0 - $0.004");
  rangeRender.unmount();

  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConversionDialog
        mappings={getAllUnitMappingsFromProduct(freePerKg)}
        product={freePerKg}
        kinds={["weight", "money"]}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  dialog = screen.getByRole("dialog");
  results = openAndEnter(dialog, "1", "g");
  const moneyRow = within(results).getByText("Money").closest("div.border-b")!;
  expect(moneyRow.querySelector("span.tabular-nums")?.textContent?.trim()).toBe(
    "$0",
  );
});
