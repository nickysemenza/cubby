import type { UsdaFoodListRow } from "@cubby/schemas/usda";
import { describe, expect, it, vi } from "vitest";

import { buildUsdaShortlist, type UsdaLookupPort } from "./usda-shortlist";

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
            : [foundationFlour, legacyFlour],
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
});
