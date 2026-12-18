import { render, screen } from "@testing-library/react";
import { ok } from "neverthrow";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { IngredientDataItem } from "~/lib/recipe-costing";
import * as echart from "~/ui/data-ink/echarts";

import RecipeCostTreemap from "./recipe-cost-treemap";

function pricedIngredient(
  id: string,
  ingredientId: string,
  name: string,
  dollars: number | null,
): IngredientDataItem {
  return {
    id,
    type: "ingredient",
    ingredient: { id: ingredientId, name },
    priceInfo:
      dollars === null
        ? undefined
        : {
            price: ok({ value: dollars }),
          },
  } as unknown as IngredientDataItem;
}

describe("RecipeCostTreemap", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows priced coverage provenance and wires keyboard navigation over priced tiles", () => {
    let capturedProps: echart.EChartProps | undefined;
    vi.spyOn(echart, "EChart").mockImplementation((props) => {
      capturedProps = props;
      return <span data-testid="mock-treemap" />;
    });

    render(
      <RecipeCostTreemap
        totalCost={5}
        ingredients={[
          pricedIngredient("row-1", "ING-1111", "Flour", 1.5),
          pricedIngredient("row-2", "ING-2222", "Olive oil", 3.5),
          pricedIngredient("row-3", "ING-3333", "Salt", null),
        ]}
      />,
    );

    expect(
      screen.getByText(
        /2 of 3 ingredients priced · \$5 total · 1 unpriced excluded from tile areas/,
      ),
    ).toBeVisible();
    expect(capturedProps?.ariaDescription).toContain("2 priced ingredients");
    expect(capturedProps?.keyboardNavigation?.bucketCount).toBe(2);
    expect(capturedProps?.keyboardNavigation?.describeBucket?.(0)).toBe(
      "Olive oil: $3.50 (70%)",
    );
    expect(capturedProps?.keyboardNavigation?.describeBucket?.(1)).toBe(
      "Flour: $1.50 (30%)",
    );
  });
});
