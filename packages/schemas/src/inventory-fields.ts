import { productCategoryFeature } from "./product-category-fields";
import { inventoryPlacementValues } from "@cubby/schemas/values/category-theme";
import { z } from "zod";
import { moneyNullable } from "./money";
import { amount } from "./codec";
import { unitMappingWithMetadata } from "./unitmapping";
import { garmentType } from "./garment";
import {
  productColorFact,
  productColorFamily,
  productSwatchHex,
} from "./product-color";

/** Cycle-safe field schemas consumed by the generated Inventory contract. */
export const inventoryPlacement = z.enum(inventoryPlacementValues);

export const inventoryValuation = moneyNullable;
export const inventoryValuationFacts = z.object({
  value: inventoryValuation,
  evidence: z.object({
    amount,
    unitMappings: z.array(unitMappingWithMetadata),
  }),
});
/**
 * A row's valuation state: valued, else whether its product has an effective
 * price the stored unit cannot reach (priceable) or none (unpriceable).
 */
export const inventoryValuationStatus = z.enum([
  "valued",
  "priceable",
  "unpriceable",
]);

import { fdcId } from "@cubby/schemas/usda-food";
import { productShortcode } from "./identifier-fields";
import { storedGtin, externalIdOut } from "./external-id";
import { timestampedFields } from "./base-entity";
import { rawProductCategory } from "./product-fields";
import { imageOut } from "./entity-definitions/field-primitives";
import { unitMappingOut } from "./unitmapping";
import { locationListRefOut } from "./location-fields";
import { displayImagesField } from "./display-images";
export const productInventoryEmbedFields = {
  id: productShortcode,
  name: z.string(),
  primaryGtin: storedGtin.nullable(),
  fdc_id: fdcId.nullable(),
  brandName: z.string().nullable(),
  model: z.string().nullable(),
  size: z.string().nullable(),
  color: z.string().nullable(),
  colorFamily: productColorFamily.nullable(),
  secondaryColorFamily: productColorFamily.nullable(),
  colorSwatchHex: productSwatchHex.nullable(),
  colorFact: productColorFact.nullable(),
  garmentType: garmentType.nullable(),
  notes: z.string().nullable(),
  expectedQuantity: z.number().int().positive().nullable(),
  category: rawProductCategory.nullable(),
  categoryFeature: productCategoryFeature.nullable(),
  price: moneyNullable,
  usdaUnavailable: z.boolean().nullable(),
  ...timestampedFields,
};

const rawProductInventoryEmbed = z.object(productInventoryEmbedFields);
export type RawProductInventoryEmbed = z.infer<typeof rawProductInventoryEmbed>;

const rawInventoryListProduct = rawProductInventoryEmbed.omit({
  notes: true,
  createdAt: true,
  updatedAt: true,
});
export type RawInventoryListProduct = z.infer<typeof rawInventoryListProduct>;

export const rawInventoryDetailProduct = z.object({
  displayImages: displayImagesField.default([]),
  ...productInventoryEmbedFields,
  images: z.array(imageOut),
  externalIds: z.array(externalIdOut),
  unitMappings: z.array(unitMappingOut),
});

export function inventoryReadSchemas<S extends z.ZodRawShape>(
  base: z.ZodObject<S>,
) {
  const list = base.extend({
    displayImages: displayImagesField,
    product: rawInventoryListProduct,
    location: locationListRefOut,
    displayName: z.string(),
  });
  const detail = base.extend({
    product: rawInventoryDetailProduct,
    location: locationListRefOut,
    displayName: z.string(),
  });

  return { output: base, list, detail };
}
