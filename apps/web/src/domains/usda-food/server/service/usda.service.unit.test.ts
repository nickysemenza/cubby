import type { FoodLookupParam, FoodSummary } from "@cubby/schemas/usda-food";
import { describe, expect, it, vi } from "vite-plus/test";

import { USDAService } from "./usda.service";

function brandedFood(
  fdcId: number,
  description: string,
  upc: string,
): FoodSummary {
  return {
    fdc_id: fdcId,
    foodInfo: {
      data_type: "branded_food",
      description,
    },
    brandedFoodInfo: {
      gtin_upc: upc,
      brand_owner: "Synthetic Foods",
      brand_name: "Synthetic Brand",
      branded_food_category: null,
      ingredients: null,
      serving: {
        serving_size: 30,
        serving_size_unit: "g",
        household_serving_fulltext: null,
      },
    },
    legacyFoodInfo: null,
    nutritionInfo: { nutrientSummary: [], nutrientsPer100: {} },
    portionInfoRaw: [],
  };
}

describe("USDAService linked-product lookups and counting", () => {
  it("counts linked foods without hydrating linked products", async () => {
    const oats = brandedFood(910001, "Synthetic oats", "000111222333");
    const broth = brandedFood(910002, "Synthetic broth", "000444555666");
    const getLinkedProducts = vi.fn(async () => {
      throw new Error("should not hydrate during count");
    });
    const getLinkedProductsBatch = vi.fn(async () => {
      throw new Error("should not hydrate during count");
    });

    const service = new USDAService(
      {
        findFood: vi.fn(async () => null),
        findFoodsBatch: vi.fn(async () => [oats, broth]),
        getFoodSummaryByID: vi.fn(async () => null),
        listFoods: vi.fn(async () => ({ data: [], count: 0 })),
      },
      getLinkedProducts,
      async () => [
        { kind: "fdc", fdc_id: 910001 },
        { kind: "fdc", fdc_id: 910002 },
      ],
      getLinkedProductsBatch,
    );

    expect(await service.countLinkedFoods(undefined, true)).toBe(2);
    expect(await service.countLinkedFoods("oats", true)).toBe(1);
    expect(
      await service.listFoods(
        "oats",
        undefined,
        { orderBy: "relevance", direction: "asc" },
        { pageIndex: 0, pageSize: 0 },
        true,
        undefined,
        true,
      ),
    ).toEqual({ data: [], count: 1 });
    expect(getLinkedProducts).not.toHaveBeenCalled();
    expect(getLinkedProductsBatch).not.toHaveBeenCalled();
  });

  it("merges and deduplicates FDC and UPC links in detail reads and linkedProducts sort", async () => {
    const foodA = brandedFood(920001, "Synthetic granola A", "000111000111");
    const foodB = brandedFood(920002, "Synthetic granola B", "000222000222");
    const prodFdcOnly = { id: "PRD-0001", name: "FDC-linked product" } as never;
    const prodUpcOnly = { id: "PRD-0002", name: "UPC-linked product" } as never;
    const prodBoth = { id: "PRD-0003", name: "Both-linked product" } as never;

    const getLinkedProductsBatch = vi.fn(async (lookups: FoodLookupParam[]) =>
      lookups.map((lookup) => {
        if (lookup.kind === "fdc" && lookup.fdc_id === 920001) {
          return [prodFdcOnly, prodBoth];
        }
        if (lookup.kind === "upc" && lookup.gtin_upc === "000111000111") {
          return [prodBoth];
        }
        if (lookup.kind === "fdc" && lookup.fdc_id === 920002) {
          return [];
        }
        if (lookup.kind === "upc" && lookup.gtin_upc === "000222000222") {
          return [prodUpcOnly];
        }
        return [];
      }),
    );
    const countLinkedProducts = vi.fn(
      async (
        groups: readonly (FoodLookupParam | readonly FoodLookupParam[])[],
      ) =>
        groups.map((group) => {
          const list = Array.isArray(group) ? group : [group];
          const hasFdcA = list.some(
            (item) => item.kind === "fdc" && item.fdc_id === 920001,
          );
          return hasFdcA ? 2 : 1;
        }),
    );

    const service = new USDAService(
      {
        findFood: vi.fn(async () => null),
        findFoodsBatch: vi.fn(async () => [foodA, foodB]),
        getFoodSummaryByID: vi.fn(async (id) => (id === 920001 ? foodA : null)),
        listFoods: vi.fn(async () => ({ data: [], count: 0 })),
      },
      vi.fn(async () => []),
      async () => [
        { kind: "fdc", fdc_id: 920001 },
        { kind: "upc", gtin_upc: "000222000222" },
      ],
      getLinkedProductsBatch,
      countLinkedProducts,
    );

    const detail = await service.getFoodSummaryByID(920001);
    expect(detail?.linkedProducts.map((p) => p.id)).toEqual([
      "PRD-0001",
      "PRD-0003",
    ]);

    const sorted = await service.listFoods(
      undefined,
      undefined,
      { orderBy: "linkedProducts", direction: "desc" },
      { pageIndex: 0, pageSize: 10 },
      true,
      undefined,
      true,
    );
    expect(sorted.data.map((row) => row.fdc_id)).toEqual([920001, 920002]);
    expect(sorted.data[0]?.linkedProducts.map((p) => p.id)).toEqual([
      "PRD-0001",
      "PRD-0003",
    ]);
    expect(countLinkedProducts).toHaveBeenCalledWith([
      [
        { kind: "fdc", fdc_id: 920001 },
        { kind: "upc", gtin_upc: "000111000111" },
      ],
      [
        { kind: "fdc", fdc_id: 920002 },
        { kind: "upc", gtin_upc: "000222000222" },
      ],
    ]);
  });

  it("slices linked foods by exact offset and limit before hydrating linked products", async () => {
    const foodA = brandedFood(930001, "Synthetic item 1", "000333000001");
    const foodB = brandedFood(930002, "Synthetic item 2", "000333000002");
    const foodC = brandedFood(930003, "Synthetic item 3", "000333000003");
    const getLinkedProductsBatch = vi.fn(async (lookups: FoodLookupParam[]) =>
      lookups.map(() => []),
    );

    const service = new USDAService(
      {
        findFood: vi.fn(async () => null),
        findFoodsBatch: vi.fn(async () => [foodA, foodB, foodC]),
        getFoodSummaryByID: vi.fn(async () => null),
        listFoods: vi.fn(async () => ({ data: [], count: 0 })),
      },
      vi.fn(async () => []),
      async () => [
        { kind: "fdc", fdc_id: 930001 },
        { kind: "fdc", fdc_id: 930002 },
        { kind: "fdc", fdc_id: 930003 },
      ],
      getLinkedProductsBatch,
    );

    const slice = await service.sliceLinkedFoods(
      undefined,
      { orderBy: "fdc_id", direction: "asc" },
      1,
      1,
      true,
    );
    expect(slice.count).toBe(3);
    expect(slice.data.map((row) => row.fdc_id)).toEqual([930002]);
    expect(getLinkedProductsBatch).toHaveBeenCalledTimes(1);
    expect(getLinkedProductsBatch).toHaveBeenCalledWith([
      { kind: "fdc", fdc_id: 930002 },
      { kind: "upc", gtin_upc: "000333000002" },
    ]);
  });
});
