import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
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

import {
  buildUsdaFoodQualityBreakdown,
  evaluateUsdaFoodQuality,
} from "./usda-quality";

type USDAServiceClient = Pick<
  USDAClient,
  "findFood" | "findFoodsBatch" | "getFoodSummaryByID" | "listFoods"
> &
  Partial<Pick<USDAClient, "getCounts">>;

const FOOD_DATA_TYPES = new Set<DataType>([
  "branded_food",
  "foundation_food",
  "sr_legacy_food",
  "survey_fndds_food",
]);

export class USDAService {
  private activeReleasePromise: Promise<string | null> | null = null;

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
      lookups: readonly (FoodLookupParam | readonly FoodLookupParam[])[],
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

  private resolveActiveRelease(): Promise<string | null> {
    if (!this.activeReleasePromise) {
      const getCounts = this.usdaClient.getCounts;
      this.activeReleasePromise = getCounts
        ? getCounts
            .call(this.usdaClient)
            .then((counts) => counts.release)
            .catch(() => null)
        : Promise.resolve(null);
    }
    return this.activeReleasePromise;
  }

  async getFoodSummaryByID(
    fdc_id: number,
  ): Promise<FoodSummaryWithLinkedProducts | null> {
    const foodSummary = await this.usdaClient.getFoodSummaryByID(fdc_id);
    if (!foodSummary) {
      return null;
    }
    return this.enrichWithLinkedProducts(foodSummary, fdc_id);
  }

  async explainFoodQuality(fdc_id: number): Promise<{
    food: FoodSummaryWithLinkedProducts;
    breakdown: NonNullable<FieldExplanationOutput["qualityBreakdown"]>;
  } | null> {
    const [foodSummary, release] = await Promise.all([
      this.usdaClient.getFoodSummaryByID(fdc_id),
      this.resolveActiveRelease(),
    ]);
    if (!foodSummary) return null;
    const food = await this.enrichWithLinkedProducts(foodSummary, fdc_id);
    return {
      food,
      breakdown: buildUsdaFoodQualityBreakdown({
        food: foodSummary,
        release,
        requestedFdcId: fdc_id,
      }),
    };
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

  async countLinkedFoods(
    nameFilter: string | undefined,
    foodsOnly = true,
  ): Promise<number> {
    const filtered = await this.loadFilteredLinkedFoods(
      nameFilter,
      undefined,
      foodsOnly,
      undefined,
    );
    return filtered.length;
  }

  async sliceLinkedFoods(
    nameFilter: string | undefined,
    sort: SortParams,
    offset: number,
    limit: number,
    foodsOnly = true,
  ): Promise<{ data: UsdaFoodListRow[]; count: number }> {
    return this.listLinkedProductFoodsSlice(
      nameFilter,
      undefined,
      sort,
      Math.max(0, offset),
      Math.max(0, limit),
      foodsOnly,
      undefined,
    );
  }

  private async enrichWithLinkedProducts(
    foodSummary: FoodSummary,
    requestedFdcId?: number,
  ): Promise<FoodSummaryWithLinkedProducts> {
    const [enrichment, release] = await Promise.all([
      this.getFoodEnrichment(foodSummary),
      this.resolveActiveRelease(),
    ]);
    return {
      ...foodSummary,
      description: foodSummary.foodInfo.description,
      ...enrichment,
      dataQuality: evaluateUsdaFoodQuality({
        food: foodSummary,
        release,
        requestedFdcId,
      }),
    };
  }

  private foodLookups(foodSummary: FoodSummaryCompact): FoodLookupParam[] {
    const lookups: FoodLookupParam[] = [
      { kind: "fdc", fdc_id: foodSummary.fdc_id },
    ];
    const upc = foodSummary.brandedFoodInfo?.gtin_upc;
    if (upc !== undefined) {
      lookups.push({ kind: "upc", gtin_upc: upc });
    }
    return lookups;
  }

  private async linkedProductsForFoods(
    foods: readonly FoodSummaryCompact[],
  ): Promise<UsdaFoodListRow["linkedProducts"][]> {
    if (foods.length === 0) return [];
    const lookups: FoodLookupParam[] = [];
    const spans: Array<{ start: number; count: number }> = [];
    for (const food of foods) {
      const start = lookups.length;
      const foodLookups = this.foodLookups(food);
      lookups.push(...foodLookups);
      spans.push({ start, count: foodLookups.length });
    }
    const linkedByLookup = this.getLinkedProductsBatch
      ? await this.getLinkedProductsBatch(lookups)
      : await Promise.all(
          lookups.map((lookup) => this.getLinkedProducts(lookup)),
        );
    if (linkedByLookup.length !== lookups.length) {
      throw new Error("USDA product batch result cardinality mismatch");
    }
    return spans.map(({ start, count }) => {
      const byId = new Map<string, UsdaFoodListRow["linkedProducts"][number]>();
      for (let i = start; i < start + count; i++) {
        for (const product of linkedByLookup[i] ?? []) {
          byId.set(product.id, product);
        }
      }
      return [...byId.values()];
    });
  }

  private async enrichFoodsWithLinkedProducts(
    foods: FoodSummaryCompact[],
  ): Promise<UsdaFoodListRow[]> {
    if (foods.length === 0) return [];
    const [linkedByFood, release] = await Promise.all([
      this.linkedProductsForFoods(foods),
      this.resolveActiveRelease(),
    ]);
    return foods.map((food, index) => ({
      ...food,
      description: food.foodInfo.description,
      inferredUnitMappings: unitMappingsFromFood(food),
      linkedProducts: linkedByFood[index] ?? [],
      dataQuality: evaluateUsdaFoodQuality({ food, release }),
    }));
  }

  private async loadFilteredLinkedFoods(
    nameFilter: string | undefined,
    dataTypeFilter: DataType | undefined,
    foodsOnly?: boolean,
    dataTypes?: DataType[],
  ): Promise<FoodSummaryCompact[]> {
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
    return [...byFdcId.values()].filter((food) => {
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
  }

  private async listLinkedProductFoods(
    nameFilter: string | undefined,
    dataTypeFilter: DataType | undefined,
    sort: SortParams,
    pagination: PaginationParams,
    foodsOnly?: boolean,
    dataTypes?: DataType[],
  ): Promise<{ data: UsdaFoodListRow[]; count: number }> {
    return this.listLinkedProductFoodsSlice(
      nameFilter,
      dataTypeFilter,
      sort,
      pagination.pageIndex * pagination.pageSize,
      pagination.pageSize,
      foodsOnly,
      dataTypes,
    );
  }

  private async listLinkedProductFoodsSlice(
    nameFilter: string | undefined,
    dataTypeFilter: DataType | undefined,
    sort: SortParams,
    offset: number,
    limit: number,
    foodsOnly?: boolean,
    dataTypes?: DataType[],
  ): Promise<{ data: UsdaFoodListRow[]; count: number }> {
    const filtered = await this.loadFilteredLinkedFoods(
      nameFilter,
      dataTypeFilter,
      foodsOnly,
      dataTypes,
    );
    if (limit <= 0) {
      return { data: [], count: filtered.length };
    }

    const linkedCounts =
      sort.orderBy === "linkedProducts"
        ? this.countLinkedProducts
          ? await this.countLinkedProducts(
              filtered.map((food) => this.foodLookups(food)),
            )
          : (await this.linkedProductsForFoods(filtered)).map(
              (products) => products.length,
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

    const selected = sorted
      .slice(offset, offset + limit)
      .map(({ food }) => food);
    return {
      data: await this.enrichFoodsWithLinkedProducts(selected),
      count: sorted.length,
    };
  }

  private async getFoodEnrichment(
    foodSummary: FoodSummary,
  ): Promise<FoodSummaryEnrichment> {
    const [linkedProducts = []] = await this.linkedProductsForFoods([
      foodSummary,
    ]);

    const inferredUnitMappings = unitMappingsFromFood(foodSummary);

    return {
      inferredUnitMappings,
      linkedProducts,
    };
  }
}
