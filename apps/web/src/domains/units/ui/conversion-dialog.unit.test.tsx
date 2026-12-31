import { testShortcode } from "@cubby/schemas/testing";
import { manualUnitMapping } from "@cubby/schemas/unitmapping";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import {
  getAllUnitMappingsFromProduct,
  type ProductMappingInput,
} from "~/lib/unit-mapping-utils";

import { ConversionDialog } from "./conversion-dialog";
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

it("resolves money via the average-aware engine for products passed through UnitMappingDisplay", () => {
  const renderWithQuery = (ui: React.ReactElement) => {
    const client = new QueryClient({
      defaultOptions: { queries: { enabled: false, retry: false } },
    });
    return render(
      <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
    );
  };
  // Product with $2 and $6 quotes: scalar `price` is $6, averaged price is $4/each.
  const quotedProduct: ProductMappingInput = {
    id: testShortcode("product", "PRD-Q001"),
    unitMappings: [
      manualUnitMapping({ value: 1, unit: "each" }, { value: 1, unit: "cup" }),
    ],
    food: null,
    labelNutrition: null,
    price: 6,
    measuredPrices: [],
    averagePrices: [{ unit: "each", price: 4, count: 2, estimated: false }],
  };
  const expensiveSibling: ProductMappingInput = {
    id: testShortcode("product", "PRD-Q002"),
    unitMappings: [
      manualUnitMapping({ value: 1, unit: "each" }, { value: 2, unit: "cup" }),
    ],
    food: null,
    labelNutrition: null,
    price: 20,
    measuredPrices: [],
    averagePrices: [{ unit: "each", price: 20, count: 1, estimated: false }],
  };

  const { unmount } = renderWithQuery(
    <UnitMappingDisplay
      mappings={[
        ...getAllUnitMappingsFromProduct(quotedProduct),
        ...getAllUnitMappingsFromProduct(expensiveSibling),
      ]}
      products={[quotedProduct, expensiveSibling]}
      kinds={["money"]}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const dialog = screen.getByRole("dialog");
  const results = within(dialog).getByRole("heading", {
    name: "Conversion Results",
  }).parentElement!;
  expect(within(results).getByText("$4")).toBeTruthy();
  expect(within(results).queryByText("$6")).toBeNull();
  unmount();

  // Measured-only product (no scalar `price` edge in mappings) still converts to money.
  const measuredOnly: ProductMappingInput = {
    id: testShortcode("product", "PRD-M001"),
    unitMappings: [
      manualUnitMapping({ value: 1, unit: "cup" }, { value: 8, unit: "oz" }),
    ],
    food: null,
    labelNutrition: null,
    price: null,
    measuredPrices: [
      {
        price: 4,
        amount: { value: 1, unit: "lb" },
        basis: "saved",
        id: testShortcode("price", "PRC-M001"),
        seller: null,
        seenOn: "2026-04-01",
        estimated: false,
        receiptCount: null,
      },
    ],
    averagePrices: [{ unit: "lb", price: 4, count: 1, estimated: false }],
  };

  const { unmount: unmountMeasured } = renderWithQuery(
    <UnitMappingDisplay
      mappings={getAllUnitMappingsFromProduct(measuredOnly)}
      products={[measuredOnly]}
      kinds={["money"]}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const measuredDialog = screen.getByRole("dialog");
  const measuredResults = within(measuredDialog).getByRole("heading", {
    name: "Conversion Results",
  }).parentElement!;
  expect(within(measuredResults).getByText("$2")).toBeTruthy();
  unmountMeasured();

  // Sibling products must not pool mappings to invent a money conversion.
  const unpricedWithCup: ProductMappingInput = {
    id: testShortcode("product", "PRD-U001"),
    unitMappings: [
      manualUnitMapping({ value: 1, unit: "cup" }, { value: 200, unit: "g" }),
    ],
    food: null,
    labelNutrition: null,
    price: null,
    measuredPrices: [],
    averagePrices: [],
  };
  const pricedOnlyByEach: ProductMappingInput = {
    id: testShortcode("product", "PRD-P001"),
    unitMappings: [
      manualUnitMapping({ value: 1, unit: "each" }, { value: 200, unit: "g" }),
    ],
    food: null,
    labelNutrition: null,
    price: 5,
    measuredPrices: [],
    averagePrices: [{ unit: "each", price: 5, count: 1, estimated: false }],
  };
  renderWithQuery(
    <UnitMappingDisplay
      mappings={[
        ...getAllUnitMappingsFromProduct(unpricedWithCup),
        ...getAllUnitMappingsFromProduct(pricedOnlyByEach),
      ]}
      products={[unpricedWithCup, pricedOnlyByEach]}
      kinds={["money"]}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const isolatedDialog = screen.getByRole("dialog");
  const isolatedResults = within(isolatedDialog).getByRole("heading", {
    name: "Conversion Results",
  }).parentElement!;
  expect(within(isolatedResults).getByText("Not convertible")).toBeTruthy();
});
