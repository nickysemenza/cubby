import {
  rawProductCategorySummary,
  productCategoryFeature,
} from "./product-category-fields";
import { locationTypeValues } from "@cubby/schemas/values/location-type-theme";
import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { z } from "zod";
import { productShortcode, locationShortcode } from "./identifier-fields";
import { money, moneyNullable } from "./money";

/** The declaration and background descendant walks share the same tree bound. */
export const MAX_LOCATION_TREE_DEPTH = 10;

export const locationType = withNativeMeta(
  z
    .enum(locationTypeValues)
    .describe("type of location (room, container, etc)"),
  { nativeRecord: true },
);

/** Location identity for stock, scan, and recommendation responses. */
export const locationRefOut = z
  .object({
    id: locationShortcode,
    name: z.string(),
  })
  .meta({ id: "RecommendationLocationTarget" });
export const locationListRefOut = locationRefOut.extend({
  type: locationType.nullable(),
});

const pricingCounts = z.object({
  priced: z.number().int().nonnegative(),
  missingPricing: z.number().int().nonnegative(),
  missingConversion: z.number().int().nonnegative().optional(),
  unknownValuation: z.number().int().nonnegative().optional(),
  miscNoPrice: z.number().int().nonnegative(),
});

const locationValuationTotals = z
  .object({
    directValuation: money,
    totalValuation: money,
    directItemCount: z.number().int().nonnegative(),
    totalItemCount: z.number().int().nonnegative(),
  })
  .meta({ id: "LocationValuationTotals" });

export const locationValuation = locationValuationTotals.extend({
  direct: pricingCounts,
  total: pricingCounts,
  installed: locationValuationTotals.optional(),
  container: locationValuationTotals.optional(),
});

export const locationIdentityProductOut = z.object({
  id: productShortcode,
  name: z.string(),
  brandName: z.string().nullable(),
  model: z.string().nullable(),
  category: rawProductCategorySummary.nullable(),
  categoryFeature: productCategoryFeature.nullable(),
  price: moneyNullable,
});
export type LocationIdentityProductOut = z.infer<
  typeof locationIdentityProductOut
>;
export type { InventoryItemForTree } from "./entity-definitions/location-read-schemas";
