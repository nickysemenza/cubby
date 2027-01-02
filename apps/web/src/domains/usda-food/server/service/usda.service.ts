import type { PaginationParams, SortParams } from "@cubby/schemas/pagination";
import type {
  FoodSummaryEnrichment,
  FoodSummaryWithLinkedProducts,
  UsdaFoodListRow,
} from "@cubby/schemas/usda";
import {
  type DataType,
  type FoodLookupParam,
  type FoodSummary,
  type FoodSummaryCompact,
  toFoodSummaryCompact,
} from "@cubby/schemas/usda-food";

import { unitMappingsFromFood } from "~/lib/unit-mapping-utils";
import type { USDAClient } from "~/server/clients/usda";
import { TraceNames, withTrace } from "~/server/observability/tracing";

type USDAServiceClient = Pick<
  USDAClient,
  "findFood" | "findFoodsBatch" | "getFoodSummaryByID" | "listFoods"
>;

const FOOD_DATA_TYPES = new Set<DataType>([
  "branded_food",
  "foundation_food",
  "sr_legacy_food",
  "survey_fndds_food",
]);

export class USDAService {
  constructor(
    private usdaClient: USDAServiceClient,
    private getLinkedProducts: (
      lookup?: FoodLookupParam,
    ) => Promise<FoodSummaryWithLinkedProducts["linkedProducts"]>,
    private getLinkedProductLookups?: () => Promise<FoodLookupParam[]>,
    private getLinkedProductsBatch?: (
      lookups: FoodLookupParam[],
    ) => Promise<FoodSummaryWithLinkedProducts["linkedProducts"][]>,
    private countLinkedProducts?: (
      lookups: FoodLookupParam[],
    ) => Promise<number[]>,
  ) {}

  async findFood(
    lookup: FoodLookupParam,
  ): Promise<FoodSummaryWithLinkedProducts | null> {
    const foodSummary = await withTrace(
      TraceNames.service("usda", "findFood"),
      async (span) => {
        span.setAttributes(lookup);
        return await this.usdaClient.findFood(lookup);
      },
    );
    if (!foodSummary) {
      return null;
    }
    return this.enrichWithLinkedProducts(foodSummary);
  }

  async getFoodSummaryByID(
    fdc_id: number,
  ): Promise<FoodSummaryWithLinkedProducts | null> {
    const foodSummary = await this.usdaClient.getFoodSummaryByID(fdc_id);
    if (!foodSummary) {
      return null;
    }
    return this.enrichWithLinkedProducts(foodSummary);
  }

  async listFoods(
    nameFilter: string | undefined,
    dataTypeFilter: DataType | undefined,
    sort: SortParams,
    pagination: PaginationParams,
    foodsOnly?: boolean,
    dataTypes?: DataType[],
    linkedProductsOnly?: boolean,
  ): Promise<{ data: UsdaFoodListRow[]; count: number }> {
    if (linkedProductsOnly || sort.orderBy === "linkedProducts") {
      return await this.listLinkedProductFoods(
        nameFilter,
        dataTypeFilter,
        sort,
        pagination,
        foodsOnly,
        dataTypes,
      );
    }

    const result = await this.usdaClient.listFoods(
      nameFilter,
      dataTypeFilter,
      sort,
      pagination,
      foodsOnly,
      dataTypes,
    );

    const enhancedData = await this.enrichFoodsWithLinkedProducts(result.data);

    return {
      data: enhancedData,
      count: result.count,
    };
  }

  private async enrichWithLinkedProducts(
    foodSummary: FoodSummary,
  ): Promise<FoodSummaryWithLinkedProducts> {
    return {
      ...foodSummary,
      description: foodSummary.foodInfo.description,
      ...(await this.getFoodEnrichment(foodSummary)),
    };
  }

  private foodLookup(foodSummary: FoodSummaryCompact): FoodLookupParam {
    const upc = foodSummary.brandedFoodInfo?.gtin_upc;
    return upc !== undefined
      ? { kind: "upc", gtin_upc: upc }
      : { kind: "fdc", fdc_id: foodSummary.fdc_id };
  }

  private async enrichFoodsWithLinkedProducts(
    foods: FoodSummaryCompact[],
  ): Promise<UsdaFoodListRow[]> {
    const lookups: FoodLookupParam[] = [];
    const lookupIndices: Array<{ fdcIdx: number; upcIdx: number | null }> = [];
    for (const food of foods) {
      const fdcIdx = lookups.length;
      lookups.push({ kind: "fdc", fdc_id: food.fdc_id });
      const upc = food.brandedFoodInfo?.gtin_upc;
      let upcIdx: number | null = null;
      if (upc !== undefined) {
        upcIdx = lookups.length;
        lookups.push({ kind: "upc", gtin_upc: upc });
      }
      lookupIndices.push({ fdcIdx, upcIdx });
    }
    const linkedByLookup = this.getLinkedProductsBatch
      ? await this.getLinkedProductsBatch(lookups)
      : await Promise.all(
          lookups.map((lookup) => this.getLinkedProducts(lookup)),
        );
    if (linkedByLookup.length !== lookups.length) {
      throw new Error("USDA product batch result cardinality mismatch");
    }
    return foods.map((food, index) => {
      const { fdcIdx, upcIdx } = lookupIndices[index]!;
      const byId = new Map<string, UsdaFoodListRow["linkedProducts"][number]>();
      for (const product of linkedByLookup[fdcIdx] ?? []) {
        byId.set(product.id, product);
      }
      if (upcIdx !== null) {
        for (const product of linkedByLookup[upcIdx] ?? []) {
          byId.set(product.id, product);
        }
      }
      return {
        ...food,
        description: food.foodInfo.description,
        inferredUnitMappings: unitMappingsFromFood(food),
        linkedProducts: [...byId.values()],
      };
    });
  }

  private async listLinkedProductFoods(
    nameFilter: string | undefined,
    dataTypeFilter: DataType | undefined,
    sort: SortParams,
    pagination: PaginationParams,
    foodsOnly?: boolean,
    dataTypes?: DataType[],
  ): Promise<{ data: UsdaFoodListRow[]; count: number }> {
    const lookups = this.getLinkedProductLookups
      ? await this.getLinkedProductLookups()
      : [];
    const foods = await this.usdaClient.findFoodsBatch(lookups);

    const byFdcId = new Map<number, FoodSummaryCompact>();
    for (const food of foods) {
      if (food) byFdcId.set(food.fdc_id, toFoodSummaryCompact(food));
    }

    const lowerName = nameFilter?.trim().toLowerCase();
    const dataTypeSet = dataTypes?.length ? new Set(dataTypes) : null;
    const filtered = [...byFdcId.values()].filter((food) => {
      if (
        lowerName &&
        !food.foodInfo.description.toLowerCase().includes(lowerName)
      ) {
        return false;
      }
      if (dataTypeFilter && food.foodInfo.data_type !== dataTypeFilter) {
        return false;
      }
      if (dataTypeSet && !dataTypeSet.has(food.foodInfo.data_type)) {
        return false;
      }
      if (
        foodsOnly &&
        !dataTypeFilter &&
        !dataTypeSet &&
        !FOOD_DATA_TYPES.has(food.foodInfo.data_type)
      ) {
        return false;
      }
      return true;
    });

    const linkedCounts =
      sort.orderBy === "linkedProducts"
        ? this.countLinkedProducts
          ? await this.countLinkedProducts(
              filtered.map((food) => this.foodLookup(food)),
            )
          : await Promise.all(
              filtered.map(
                async (food) =>
                  (await this.getLinkedProducts(this.foodLookup(food))).length,
              ),
            )
        : [];
    if (
      sort.orderBy === "linkedProducts" &&
      linkedCounts.length !== filtered.length
    ) {
      throw new Error("USDA product count cardinality mismatch");
    }

    const direction = sort.direction === "asc" ? 1 : -1;
    const sorted = filtered
      .map((food, index) => ({
        food,
        linkedCount: linkedCounts[index],
      }))
      .sort((a, b) => {
        const result =
          sort.orderBy === "linkedProducts"
            ? (a.linkedCount ?? 0) - (b.linkedCount ?? 0)
            : sort.orderBy === "data_type"
              ? a.food.foodInfo.data_type.localeCompare(
                  b.food.foodInfo.data_type,
                )
              : sort.orderBy === "fdc_id"
                ? a.food.fdc_id - b.food.fdc_id
                : a.food.foodInfo.description.localeCompare(
                    b.food.foodInfo.description,
                  );
        return result === 0
          ? a.food.foodInfo.description.localeCompare(
              b.food.foodInfo.description,
            )
          : result * direction;
      });

    const start = pagination.pageIndex * pagination.pageSize;
    const selected = sorted
      .slice(start, start + pagination.pageSize)
      .map(({ food }) => food);
    return {
      data: await this.enrichFoodsWithLinkedProducts(selected),
      count: sorted.length,
    };
  }

  private async getFoodEnrichment(
    foodSummary: FoodSummary,
  ): Promise<FoodSummaryEnrichment> {
    const linkedProducts: FoodSummaryWithLinkedProducts["linkedProducts"] =
      await this.getLinkedProducts(this.foodLookup(foodSummary));

    const inferredUnitMappings = unitMappingsFromFood(foodSummary);

    return {
      inferredUnitMappings,
      linkedProducts,
    };
  }
}
