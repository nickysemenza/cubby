import { productFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/product";
import {
  type ProductAveragePrice,
  productPricingOut,
} from "@cubby/schemas/product-fields";
import { testShortcode } from "@cubby/schemas/testing";
import { manualUnitMapping } from "@cubby/schemas/unitmapping";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { mock } from "~/lib/test/mock-schema";

import { ProductNutrition } from "./slots";

const productDetailOut = productFieldEnvelopeSchemas.detail;

let harness: ReturnType<typeof createEditorBrowserTestHarness>;
beforeEach(() => {
  harness = createEditorBrowserTestHarness();
});
afterEach(() => harness.dispose());

const each = (price: number): ProductAveragePrice => ({
  unit: "each",
  price,
  count: 1,
  estimated: false,
});

// 200 g holding 20 g of protein, last stored at $6.
it.each([
  { averages: [], cost: null },
  { averages: [each(4)], cost: "$0.20 / g protein" },
])(
  "prices protein from live averages, never the stored price: $cost",
  ({ averages, cost }) => {
    const fields = productDetailOut.shape.fields.shape;
    const base = mock(productDetailOut, { seed: 1 });
    render(
      <ProductNutrition
        record={{
          ...base,
          id: testShortcode("product", "PRD-SNACK"),
          name: "Synthetic snack",
          labelNutrition: {
            servingGrams: 100,
            nutrients: { kcal: 100, protein: 10 },
            source: null,
          },
          unitMappings: [
            {
              ...manualUnitMapping(
                { value: 1, unit: "each" },
                { value: 200, unit: "g" },
              ),
              id: "synthetic-size",
              createdAt: new Date(0),
              updatedAt: new Date(0),
            },
          ],
          fields: {
            ...base.fields,
            food: fieldValueFixture(fields.food, null),
            price: fieldValueFixture(fields.price, 6),
            brandName: fieldValueFixture(fields.brandName, null),
            pricing: fieldValueFixture(
              fields.pricing,
              mock(productPricingOut, {
                seed: 1,
                overrides: { measuredPrices: [], averagePrices: averages },
              }),
            ),
          },
        }}
        place={{} as never}
      />,
      { wrapper: harness.wrapper },
    );
    expect(screen.getByText(/g protein \/ 100 kcal/)).toBeVisible();
    expect(screen.queryByText(/\/ g protein/)?.textContent ?? null).toBe(cost);
  },
);
