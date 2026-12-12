import type { UsdaFoodListRow } from "@cubby/schemas/usda";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildUsdaShortlist,
  type UsdaLookupPort,
  usdaQueryVariants,
} from "./usda-shortlist";

function syntheticFood(
  fdcId: number,
  dataType: UsdaFoodListRow["foodInfo"]["data_type"],
  description: string,
): UsdaFoodListRow {
  return {
    fdc_id: fdcId,
    description,
    foodInfo: {
      fdc_id: fdcId,
      data_type: dataType,
      description,
    },
    nutritionInfo: { nutrientsPer100: {} },
    portionInfoRaw: [],
    inferredUnitMappings: [],
    linkedProducts: [],
  } as unknown as UsdaFoodListRow;
}

describe("buildUsdaShortlist", () => {
  it("keeps foundation_food candidates without ndb_number or gtin_upc and queries by relevance", async () => {
    const foundationFlour = syntheticFood(
      789973,
      "foundation_food",
      "Flour, wheat, all-purpose, unenriched, unbleached",
    );
    const legacyFlour = {
      ...syntheticFood(169761, "sr_legacy_food", "Wheat flour, white"),
      legacyFoodInfo: { ndb_number: 20081 },
    } as UsdaFoodListRow;

    const listFoods = vi.fn<UsdaLookupPort["listFoods"]>(
      async (_query, dataType) => ({
        data:
          dataType === "sr_legacy_food"
            ? [legacyFlour]
            : dataType === "foundation_food"
              ? [foundationFlour, legacyFlour]
              : [],
        count: 2,
      }),
    );

    const shortlist = await buildUsdaShortlist(
      { listFoods },
      "all-purpose flour",
    );

    expect(shortlist.map((entry) => entry.fdcId)).toEqual([169761, 789973]);
    expect(listFoods).toHaveBeenCalled();
    for (const call of listFoods.mock.calls) {
      expect(call[2]).toEqual({ orderBy: "relevance", direction: "asc" });
    }
  });

  it("canonicalizes v2 names/forms/edible_state and skips branded_food when generic results are sufficient", async () => {
    const variants = usdaQueryVariants("AP flour");
    expect(variants[0]).toBe("all-purpose flour");

    const formVariants = usdaQueryVariants("butter", {
      canonicalName: "butter",
      form: "salted",
    });
    expect(formVariants[0]).toBe("butter salted");

    const cookedVariants = usdaQueryVariants("2 cups cooked jasmine rice");
    expect(cookedVariants[0]).toBe("cooked jasmine rice");

    const genericRows = [1, 2, 3, 4, 5].map((n) =>
      syntheticFood(1000 + n, "sr_legacy_food", `Flour variant ${n}`),
    );
    const listFoods = vi.fn<UsdaLookupPort["listFoods"]>(
      async (_query, dataType) => ({
        data: dataType === "sr_legacy_food" ? genericRows : [],
        count: genericRows.length,
      }),
    );

    const shortlist = await buildUsdaShortlist({ listFoods }, "AP flour");
    expect(shortlist).toHaveLength(5);
    const queriedTypes = listFoods.mock.calls.map((call) => call[1]);
    expect(queriedTypes).toContain("sr_legacy_food");
    expect(queriedTypes).toContain("foundation_food");
    expect(queriedTypes).not.toContain("branded_food");
  });

  it("queries branded_food when brand is present or generic queries return few results", async () => {
    const brandedCookie = syntheticFood(
      900001,
      "branded_food",
      "Lotus Biscoff Cookies",
    );
    const listFoods = vi.fn<UsdaLookupPort["listFoods"]>(
      async (_query, dataType) => ({
        data: dataType === "branded_food" ? [brandedCookie] : [],
        count: dataType === "branded_food" ? 1 : 0,
      }),
    );

    const shortlist = await buildUsdaShortlist(
      { listFoods },
      "Biscoff cookies",
      25,
      { brand: "Biscoff" },
    );

    expect(shortlist.map((entry) => entry.fdcId)).toEqual([900001]);
    expect(
      listFoods.mock.calls.some((call) => call[1] === "branded_food"),
    ).toBe(true);
  });
});
