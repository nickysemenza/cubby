import type { ProductId } from "@cubby/schemas/identifiers";
import type { ProductAttributes } from "@cubby/schemas/product-rating-profiles";
import { and, eq, notInArray, type SQL, sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";
import { product } from "~/server/db/schema";

/** What `Product_name_brandId_key` compares beside the name and Brand. */
export const productVariantSql = (size: SQL, attributes: SQL): SQL =>
  sql`md5(coalesce(${size}, '') || ${attributes}::text)`;

/** Whether a Product row is this size and these attributes, as the index reads them. */
export const isProductVariant = (variant: {
  size?: string | null;
  attributes?: ProductAttributes;
}): SQL =>
  sql`${productVariantSql(sql`${product.size}`, sql`${product.attributes}`)} = ${productVariantSql(
    sql`${variant.size ?? null}::text`,
    sql`${JSON.stringify(variant.attributes ?? {})}::jsonb`,
  )}`;

/**
 * Another live Product that already is this name, Brand, size and attributes,
 * which `Product_name_brandId_key` would refuse. Unbranded Products never clash.
 */
export async function findProductIdentityPeer(
  db: Pick<RepositoryQueryClient, "select">,
  identity: Pick<typeof product.$inferSelect, "name" | "brandId" | "size"> & {
    attributes: ProductAttributes;
  },
  exceptIds: readonly ProductId[] = [],
) {
  if (!identity.brandId) return null;
  const [peer] = await db
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        eq(product.name, identity.name),
        eq(product.brandId, identity.brandId),
        isProductVariant(identity),
        notInArray(product.id, [...exceptIds]),
      ),
    )
    .limit(1);
  return peer ?? null;
}
