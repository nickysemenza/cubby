import { describe, expect, it } from "vite-plus/test";

import {
  rollupLocationCategoryMatrix,
  UNCATEGORIZED_ITEM_KEY,
} from "./location-category-matrix-rollup";

describe("rollupLocationCategoryMatrix", () => {
  it("rolls up nested storage bins into parent rooms and collapses child categories into roots", () => {
    const result = rollupLocationCategoryMatrix({
      locations: [
        { id: "LOC-kitchen", parentId: null },
        { id: "LOC-pantry", parentId: "LOC-kitchen" },
        { id: "LOC-shelf", parentId: "LOC-pantry" },
      ],
      categories: [
        { id: "CAT-food", parentId: null },
        { id: "CAT-spices", parentId: "CAT-food" },
        { id: "CAT-tools", parentId: null },
      ],
      cells: [
        {
          locationId: "LOC-shelf",
          productCategoryId: "CAT-spices",
          entries: 8,
          valuation: 36.5,
          unvalued: 1,
        },
        {
          locationId: "LOC-pantry",
          productCategoryId: "CAT-food",
          entries: 4,
          valuation: 18,
          unvalued: 0,
        },
        {
          locationId: "LOC-kitchen",
          productCategoryId: null,
          entries: 2,
          valuation: null,
          unvalued: 2,
        },
      ],
    });

    expect(result.locationTotals.get("LOC-kitchen")).toEqual({
      entries: 14,
      valuationCents: 5450,
      unvalued: 3,
    });
    expect(result.splitsByLocation.get("LOC-kitchen")?.get("CAT-food")).toEqual(
      {
        entries: 12,
        valuationCents: 5450,
        unvalued: 1,
      },
    );
    expect(
      result.splitsByLocation.get("LOC-kitchen")?.get(UNCATEGORIZED_ITEM_KEY),
    ).toEqual({
      entries: 2,
      valuationCents: 0,
      unvalued: 2,
    });
    expect(result.categorySubtreeByRoot.get("CAT-food")?.toSorted()).toEqual([
      "CAT-food",
      "CAT-spices",
    ]);
    expect(result.grandTotal).toEqual({
      entries: 14,
      valuationCents: 5450,
      unvalued: 3,
    });
  });
});
