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

it("keeps money conversions strictly inverse in both directions across averaged, measured, multi-product, unpriced, and legacy inputs", () => {
  const renderWithQuery = (ui: React.ReactElement) => {
    const client = new QueryClient({
      defaultOptions: { queries: { enabled: false, retry: false } },
    });
    return render(
      <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
    );
  };

  const setDialogAmount = (
    dialog: HTMLElement,
    value: string,
    unit: string,
  ) => {
    const valueInput = within(dialog).getByLabelText("Amount Value");
    const unitInput = within(dialog).getByLabelText("Amount Unit");
    fireEvent.change(valueInput, { target: { value } });
    fireEvent.blur(valueInput);
    fireEvent.change(unitInput, { target: { value: unit } });
  };

  const readRowText = (dialog: HTMLElement, label: string) => {
    const results = within(dialog).getByRole("heading", {
      name: "Conversion Results",
    }).parentElement!;
    const labelNode = within(results).getByText(label);
    return labelNode.closest(".border-b")?.textContent ?? "";
  };

  // (1) One product with $2 and $6 quotes (avg $4/each) and 1 each = 120 g,
  //     plus a replaced stored money edge (1 cup = $1) that must never take part.
  const quotedProduct: ProductMappingInput = {
    id: testShortcode("product", "PRD-BID1"),
    unitMappings: [
      manualUnitMapping({ value: 1, unit: "each" }, { value: 120, unit: "g" }),
      manualUnitMapping(
        { value: 1, unit: "cup" },
        { value: 1, unit: "dollar" },
      ),
    ],
    food: null,
    labelNutrition: null,
    price: 6,
    measuredPrices: [],
    averagePrices: [{ unit: "each", price: 4, count: 2, estimated: false }],
  };
  {
    const { unmount } = renderWithQuery(
      <UnitMappingDisplay
        mappings={getAllUnitMappingsFromProduct(quotedProduct)}
        products={[quotedProduct]}
        kinds={["weight", "volume", "money"]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Convert" }));
    const dialog = screen.getByRole("dialog");

    setDialogAmount(dialog, "120", "g");
    expect(readRowText(dialog, "Money")).toContain("$4");
    expect(readRowText(dialog, "Money")).not.toContain("$6");

    // Reverse: $4 must give 120 g (not 80 g from the scalar $6 edge), and no $1/cup leak.
    setDialogAmount(dialog, "4", "dollar");
    expect(readRowText(dialog, "Weight")).toContain("120 g");
    expect(readRowText(dialog, "Weight")).not.toContain("80 g");
    expect(readRowText(dialog, "Volume")).toContain("Not convertible");

    setDialogAmount(dialog, "1", "cup");
    expect(readRowText(dialog, "Money")).toContain("Not convertible");
    unmount();
  }

  // (2) Product with only measured prices ($4/lb, 1 cup = 8 oz, price: null).
  const measuredOnly: ProductMappingInput = {
    id: testShortcode("product", "PRD-BID2"),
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
        id: testShortcode("price", "PRC-BID2"),
        seller: null,
        seenOn: "2026-04-01",
        estimated: false,
        receiptCount: null,
      },
    ],
    averagePrices: [{ unit: "lb", price: 4, count: 1, estimated: false }],
  };
  {
    const { unmount } = renderWithQuery(
      <UnitMappingDisplay
        mappings={getAllUnitMappingsFromProduct(measuredOnly)}
        products={[measuredOnly]}
        kinds={["weight", "volume", "money"]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Convert" }));
    const dialog = screen.getByRole("dialog");

    setDialogAmount(dialog, "1", "cup");
    expect(readRowText(dialog, "Money")).toContain("$2");

    setDialogAmount(dialog, "2", "dollar");
    expect(readRowText(dialog, "Weight")).toMatch(/226\.8\s*g|226\.796\s*g/);
    expect(readRowText(dialog, "Volume")).toMatch(
      /236\.59\s*ml|236\.588\s*ml|236\.6\s*ml/,
    );
    unmount();
  }

  // (3) Two linked products with different averages: cheaper ($4 for 120 g) wins
  //     in both directions, and the more expensive ($10 for 120 g) does not pool.
  const expensiveSibling: ProductMappingInput = {
    id: testShortcode("product", "PRD-BID3"),
    unitMappings: [
      manualUnitMapping({ value: 1, unit: "each" }, { value: 120, unit: "g" }),
      manualUnitMapping({ value: 1, unit: "each" }, { value: 1, unit: "cup" }),
    ],
    food: null,
    labelNutrition: null,
    price: 10,
    measuredPrices: [],
    averagePrices: [{ unit: "each", price: 10, count: 1, estimated: false }],
  };
  {
    const { unmount } = renderWithQuery(
      <UnitMappingDisplay
        mappings={[
          ...getAllUnitMappingsFromProduct(quotedProduct),
          ...getAllUnitMappingsFromProduct(expensiveSibling),
        ]}
        products={[quotedProduct, expensiveSibling]}
        kinds={["weight", "volume", "money"]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Convert" }));
    const dialog = screen.getByRole("dialog");

    // Forward & reverse on weight: quotedProduct ($4/120 g) wins over expensiveSibling ($10/120 g).
    setDialogAmount(dialog, "120", "g");
    expect(readRowText(dialog, "Money")).toContain("$4");

    setDialogAmount(dialog, "4", "dollar");
    expect(readRowText(dialog, "Weight")).toContain("120 g");

    // Forward & reverse on volume: only expensiveSibling converts cup ($10/cup), no pooling.
    setDialogAmount(dialog, "1", "cup");
    expect(readRowText(dialog, "Money")).toContain("$10");

    setDialogAmount(dialog, "10", "dollar");
    expect(readRowText(dialog, "Volume")).toMatch(
      /236\.59\s*ml|236\.588\s*ml|236\.6\s*ml/,
    );
    unmount();
  }

  // (4) Unpriced product: physical conversions work, money is not convertible in either direction.
  const unpriced: ProductMappingInput = {
    id: testShortcode("product", "PRD-BID4"),
    unitMappings: [
      manualUnitMapping({ value: 1, unit: "each" }, { value: 120, unit: "g" }),
    ],
    food: null,
    labelNutrition: null,
    price: null,
    measuredPrices: [],
    averagePrices: [],
  };
  {
    const { unmount } = renderWithQuery(
      <UnitMappingDisplay
        mappings={getAllUnitMappingsFromProduct(unpriced)}
        products={[unpriced]}
        kinds={["weight", "money"]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Convert" }));
    const dialog = screen.getByRole("dialog");

    setDialogAmount(dialog, "1", "each");
    expect(readRowText(dialog, "Weight")).toContain("120 g");
    expect(readRowText(dialog, "Money")).toContain("Not convertible");

    setDialogAmount(dialog, "4", "dollar");
    expect(readRowText(dialog, "Weight")).toContain("Not convertible");
    unmount();
  }

  // (5) Old evidence without averagePrices keeps scalar fallback consistently in both directions.
  const legacy: ProductMappingInput = {
    id: testShortcode("product", "PRD-BID5"),
    unitMappings: [
      manualUnitMapping({ value: 1, unit: "each" }, { value: 120, unit: "g" }),
    ],
    food: null,
    labelNutrition: null,
    price: 6,
    measuredPrices: [],
  };
  {
    const { unmount } = renderWithQuery(
      <UnitMappingDisplay
        mappings={getAllUnitMappingsFromProduct(legacy)}
        products={[legacy]}
        kinds={["weight", "money"]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Convert" }));
    const dialog = screen.getByRole("dialog");

    setDialogAmount(dialog, "120", "g");
    expect(readRowText(dialog, "Money")).toContain("$6");

    setDialogAmount(dialog, "6", "dollar");
    expect(readRowText(dialog, "Weight")).toContain("120 g");

    setDialogAmount(dialog, "4", "dollar");
    expect(readRowText(dialog, "Weight")).toContain("80 g");
    unmount();
  }
});
