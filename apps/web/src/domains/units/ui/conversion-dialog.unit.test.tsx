import type { AmountKind } from "@cubby/recipebridge";
import { testShortcode } from "@cubby/schemas/testing";
import { manualUnitMapping } from "@cubby/schemas/unitmapping";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import {
  getAllUnitMappingsFromProduct,
  type ProductMappingInput,
} from "~/lib/unit-mapping-utils";

import { ConversionDialog, explainDialogAmount } from "./conversion-dialog";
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
  overrides: Partial<ProductMappingInput>,
): ProductMappingInput => ({
  id: testShortcode("product", id),
  unitMappings: [manualUnitMapping(each, { value: 120, unit: "g" })],
  food: null,
  labelNutrition: null,
  price: null,
  measuredPrices: [],
  averagePrices: [],
  ...overrides,
});

/** Converted value for each kind, or null, exactly as the dialog resolves it. */
const convert = (
  products: readonly ProductMappingInput[],
  value: number,
  unit: string,
  kinds: readonly AmountKind[],
) =>
  explainDialogAmount(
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
