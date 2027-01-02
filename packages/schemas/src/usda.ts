import { productFieldEnvelopeSchemas } from "./generated/entity-field-envelopes.product.gen";
import usdaFoodEntity from "./entity-definitions/17-usda-food.entity";
import { dataTypeEnum, fdcId, foodLookupParam } from "@cubby/schemas/usda-food";
import { z } from "zod";
import {
  createPaginatedResponseSchema,
  createSortPaginationFields,
  oneOrMany,
} from "./pagination";
import { generatedEntitySort } from "./generated/entity-sort.gen";
import type { GeneratedEntitySortField } from "./generated/entity-sort.gen";

const usdaReadSchemas = usdaFoodEntity.readSchemas;

export type USDAFoodSortField = GeneratedEntitySortField<"usda-food">;

export const usdaListInput = z.object({
  filters: z.object({
    nameFilter: z.string().optional(),
    dataTypeFilter: oneOrMany(dataTypeEnum).optional(),
    dataTypes: z.array(dataTypeEnum).optional(),
    foodsOnly: z.boolean().optional(),
    linkedProductsOnly: z.boolean().optional(),
  }),
  ...createSortPaginationFields({
    sortableFields: generatedEntitySort["usda-food"].fields,
    defaultSort: generatedEntitySort["usda-food"].default,
  }),
});

export const usdaFoodLookupInput = foodLookupParam;

export const usdaFoodIdInput = z.object({
  id: fdcId,
});

// Enhanced food summary with unit mappings and linked products.
const linkedProducts = z.array(productFieldEnvelopeSchemas.output);

export const foodSummaryWithLinkedProducts = usdaReadSchemas.output.extend({
  linkedProducts,
});

export type FoodSummaryWithLinkedProducts = z.infer<
  typeof foodSummaryWithLinkedProducts
>;

const foodSummaryEnrichment = foodSummaryWithLinkedProducts.pick({
  inferredUnitMappings: true,
  linkedProducts: true,
});

export type FoodSummaryEnrichment = z.infer<typeof foodSummaryEnrichment>;

/** A USDA list or search row: the food without its full nutrient table. */
export const usdaFoodListRow = usdaReadSchemas.list.extend({
  linkedProducts,
});

export type UsdaFoodListRow = z.infer<typeof usdaFoodListRow>;

export const usdaFoodListOut = createPaginatedResponseSchema(usdaFoodListRow);
