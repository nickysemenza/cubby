import { and, eq } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { product, vendor } from "~/server/db/schema";

/** Core identity columns shared across product candidate queries. */
export const productCandidateIdentityColumns = {
  id: product.id,
  shortcode: product.shortcode,
  name: product.name,
  brandId: product.brandId,
  categoryId: product.categoryId,
  model: product.model,
  size: product.size,
  color: product.color,
  fit: product.fit,
  aliases: product.aliases,
};

/** Left-join predicate attaching the live brand Vendor row to `product`. */
export const liveProductBrandJoin = and(
  eq(vendor.id, product.brandId),
  notDeleted(vendor),
);
