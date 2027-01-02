import { booleanOptions } from "./filter-helpers";
import { readField, hiddenField } from "./field-policy";
import { defineEntity } from "./definition.js";
import { unitMappingWithMetadata } from "@cubby/schemas/unitmapping";
import {
  brandedFoodInfo,
  foodSummaryCompact,
  dataTypeEnum,
  dataTypeLabel,
  fdcId,
  foodInfo,
  foodPortion,
  legacyFoodInfo,
  nutritionInfo,
} from "@cubby/schemas/usda-food";
import { z } from "zod";
import { dataQuality } from "../data-quality-shape.js";
import { rawProductOutput as productTopLevelOut } from "../product-raw-read.js";
const entity = defineEntity(
  {
    key: "usda-food",
    names: "USDA Food",
    route: {
      detailParamOverride: "id",
      nativeRead: "usdaFood",
      list: null,
      detail: null,
    },
    table: null,
    presentation: {
      titleField: "description",
      domain: "cook",
      description: "USDA foods available for product nutrition links.",
      emptyState: {
        title: "Nothing found in the USDA database",
        description: "Search for a food to pull in its nutrition details.",
      },
      sections: [
        {
          // The label: nutrients per 100 g or mL, and the ingredients.
          kind: "facts",
          id: "nutrition",
          title: "Nutrition",
          weight: "answer",
          fields: ["nutritionInfo"],
        },
        {
          kind: "facts",
          id: "portions",
          title: "Portions",
          weight: "content",
          fields: ["portionInfoRaw"],
        },
        {
          kind: "facts",
          id: "unit-conversions",
          title: "Unit conversions",
          weight: "content",
          fields: ["inferredUnitMappings"],
        },
        {
          kind: "facts",
          id: "products",
          title: "Products",
          weight: "content",
          fields: ["linkedProducts"],
        },
        {
          kind: "facts",
          id: "food",
          title: "Food",
          fields: ["brandedFoodInfo"],
        },
        {
          kind: "facts",
          id: "source",
          title: "Source",
          fields: ["fdc_id", "foodInfo", "legacyFoodInfo"],
        },
      ],
      list: {
        primarySearch: {
          key: "nameFilter",
          placeholder: "Search USDA foods...",
        },
      },
    },
    model: {
      fields: [
        readField("fdc_id", fdcId, {
          kind: "identifier",
          display: { mobile: { slot: "meta", priority: 20 } },
          provenance: "USDA identifiers",
          explanation: {
            ruleId: "usda-food.fdc-id",
            description:
              "This identifier comes from the current USDA food record.",
            readPath: "fdc_id",
            sourceDependencies: [
              { path: "fdc_id", label: "USDA food identifier" },
            ],
          },
        }),
        hiddenField("description", z.string()),
        readField("brandedFoodInfo", brandedFoodInfo.nullable(), {
          display: { list: false },
          provenance: "USDA food record",
          explanation: {
            ruleId: "usda-food.branded-food-info",
            description:
              "Branded food information is normalized from the current USDA food record when the record is branded.",
            readPath: "brandedFoodInfo",
            sourceDependencies: [
              {
                path: "brandedFoodInfo",
                label: "Current USDA branded food record",
              },
            ],
          },
        }),
        readField("foodInfo", foodInfo, {
          display: { columnGroup: "Food" },
          provenance: "USDA food record",
          explanation: {
            ruleId: "usda-food.food-info",
            description:
              "Food information is normalized from the current USDA food record returned by the USDA reader.",
            readPath: "foodInfo",
            sourceDependencies: [
              { path: "foodInfo", label: "Current USDA food record" },
            ],
          },
        }),
        readField("legacyFoodInfo", legacyFoodInfo.nullable(), {
          display: { list: false },
          provenance: "USDA food record",
          explanation: {
            ruleId: "usda-food.legacy-food-info",
            description:
              "Legacy food information is normalized from the current USDA food record when that legacy shape is present.",
            readPath: "legacyFoodInfo",
            sourceDependencies: [
              {
                path: "legacyFoodInfo",
                label: "Current USDA legacy food record",
              },
            ],
          },
        }),
        readField("nutritionInfo", nutritionInfo, {
          display: { list: false },
          provenance: "USDA food record",
          explanation: {
            ruleId: "usda-food.nutrition",
            description:
              "Nutrition is normalized from the nutrient values in the current USDA food record.",
            readPath: "nutritionInfo",
            sourceDependencies: [
              { path: "nutritionInfo", label: "Current USDA nutrient values" },
            ],
          },
        }),
        readField("portionInfoRaw", z.array(foodPortion), {
          display: { list: false },
          provenance: "USDA food record",
          explanation: {
            ruleId: "usda-food.portions",
            description:
              "Portions are the serving measures supplied by the current USDA food record.",
            readPath: "portionInfoRaw",
            sourceDependencies: [
              { path: "portionInfoRaw", label: "Current USDA portions" },
            ],
          },
        }),
        readField("inferredUnitMappings", z.array(unitMappingWithMetadata), {
          display: { list: false },
          provenance: "USDA portion inference",
          explanation: {
            ruleId: "usda-food.inferred-unit-mappings",
            description:
              "Unit mappings are inferred from the portions in the current USDA food record.",
            readPath: "inferredUnitMappings",
            sourceDependencies: [
              { path: "portionInfoRaw", label: "USDA portions" },
            ],
          },
        }),
        readField("linkedProducts", z.array(productTopLevelOut), {
          kind: "json",
          reference: { entity: "product", multiple: true },
          display: {
            mobile: { slot: "meta", priority: 30 },
            columnGroup: "Catalog",
            columnLabel: "Products",
          },
          explanation: {
            ruleId: "usda-food.linked-products",
            description:
              "Linked products are live Cubby products whose food identifier resolves to this USDA record.",
            readPath: "linkedProducts",
            sourceDependencies: [
              { path: "linkedProducts", label: "Linked Cubby products" },
            ],
          },
        }),
      ],

      // Declared exception: a USDA list reads the external USDA release, not a
      // table, so the list field compiler builds no ORDER BY for it;
      // `usda.service.ts` orders by these values. `data_type` lives inside the
      // `foodInfo` blob, `relevance` is a search-only score, and
      // `linkedProducts` orders by its count.
      derived: {
        data_type: { type: "text" },
        relevance: { type: "number" },
        linkedProducts: { type: "number" },
      },
      sort: {
        fields: [
          "fdc_id",
          "description",
          "data_type",
          "relevance",
          "linkedProducts",
        ],
      },
    },
    fields: null,
    filters: {
      descriptors: [
        {
          columnId: "nameFilter",
          field: "nameFilter",
          kind: "text",
          placeholder: "Search USDA foods...",
          wire: { kind: "param", name: "nameFilter" },
          deriveSchema: false,
        },
        {
          columnId: "dataTypeFilter",
          label: "Type",
          field: "dataTypeFilter",
          kind: "multiselect",
          placeholder: "Filter by USDA data type...",
          options: dataTypeEnum.options.map((value) => ({
            value,
            label: dataTypeLabel(value),
          })),
          // USDA's standalone read keeps dataTypeFilter scalar and uses dataTypes
          // for plural values; the generic derived select schema is one-or-many.
          wire: { kind: "param", name: "dataTypeFilter" },
          deriveSchema: false,
        },
        {
          columnId: "foodsOnly",
          label: "Records",
          kind: "boolean",
          placeholder: "Filter to foods...",
          options: booleanOptions("Foods only", "All records"),
          wire: { kind: "param", name: "foodsOnly" },
          deriveSchema: false,
        },
        {
          columnId: "linkedProductsOnly",
          label: "Linked products",
          kind: "boolean",
          options: booleanOptions("Linked to products", "Any linkage"),
          wire: { kind: "param", name: "linkedProductsOnly" },
          deriveSchema: false,
        },
      ],
    },
    capabilities: {
      auditable: false,
      countable: false,
      softDelete: false,
      mcp: ["get", "list"],
      dataQuality: {
        displayImage: false,
        checks: [
          {
            id: "usda_food_release",
            facet: "provenance",
            tier: "essential",
            label: "USDA release",
            satisfiedLabel: "USDA release found",
            placement: { section: "source" },
            message: "Active USDA release metadata is missing for this food.",
          },
          {
            id: "usda_food_revision",
            facet: "identity",
            tier: "essential",
            label: "Food revision",
            satisfiedLabel: "Food revision found",
            placement: { section: "source" },
            message:
              "This food revision was not found in the active USDA release.",
          },
          {
            id: "usda_food_nutrient_basis",
            facet: "content",
            tier: "core",
            label: "Nutrient basis",
            satisfiedLabel: "Nutrient basis known",
            placement: { section: "nutrition" },
            message:
              "The nutrient basis (per 100 g or per 100 mL) could not be determined.",
          },
        ],
      },
    },
    extensions: { ports: {} },
  },
  undefined,
  (base) => ({
    output: base.extend({
      dataQuality: dataQuality.optional(),
    }),
    list: base.extend({
      nutritionInfo: foodSummaryCompact.shape.nutritionInfo,
      dataQuality: dataQuality.optional(),
    }),
    detail: base.extend({
      dataQuality: dataQuality.optional(),
    }),
  }),
);

export default entity;
