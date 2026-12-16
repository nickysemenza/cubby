import {
  parseEntityId,
  type ProductCategoryId,
  type ProductCategoryShortcode,
} from "@cubby/schemas/identifiers";
import {
  productCategoryFeature,
  type ProductCategoryFeature,
} from "@cubby/schemas/product-category-fields";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { and, asc, eq, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { productCategory } from "~/server/db/schema";

const parseFeature = (feature: string | null): ProductCategoryFeature | null =>
  productCategoryFeature.nullable().parse(feature);

export const effectiveFeature = effectiveFieldSql<string | null>(
  "productCategory",
  "feature",
);

/** The inherited behavior binding for one category; null means no binding. */
export async function getCategoryFeature(
  db: Database | DrizzleTransaction,
  categoryId: ProductCategoryId | null,
): Promise<ProductCategoryFeature | null> {
  if (!categoryId) return null;
  const rows = await unwrapDb(db).execute<{ feature: string | null }>(
    sql`SELECT ${effectiveFieldSql("productCategory", "feature", { id: sql`${categoryId}::uuid` })} AS feature`,
  );
  return parseFeature(rows.rows[0]?.feature ?? null);
}

/** Resolve live codes and their effective features in one database snapshot. */
export async function getCategoryFeaturesByShortcode(
  db: Database | DrizzleTransaction,
  codes: readonly string[],
): Promise<Map<string, ProductCategoryFeature | null>> {
  const canonicalByInput = new Map<string, ProductCategoryShortcode>();
  for (const code of codes) {
    const parsed = parseShortcode(code);
    if (parsed?.type === "productCategory")
      canonicalByInput.set(code, parsed.shortcode);
  }
  if (canonicalByInput.size === 0) return new Map();
  const rows = await unwrapDb(db)
    .select({ shortcode: productCategory.shortcode, feature: effectiveFeature })
    .from(productCategory)
    .where(
      and(
        sql`${productCategory.shortcode} = ANY(${textArrayParam([...new Set(canonicalByInput.values())])})`,
        notDeleted(productCategory),
      ),
    );
  const features = new Map(
    rows.map(({ shortcode, feature }) => [shortcode, parseFeature(feature)]),
  );
  const resolved = new Map<string, ProductCategoryFeature | null>();
  for (const [input, canonical] of canonicalByInput) {
    const feature = features.get(canonical);
    if (feature !== undefined) resolved.set(input, feature);
  }
  return resolved;
}

/**
 * Keeps an already-selected compatible descendant. If none was selected (or it
 * belongs to another feature tree), selects the category bound to that feature.
 */
export async function resolveProductCategory(
  db: Database | DrizzleTransaction,
  requestedId: ProductCategoryId | null,
  requiredFeature: ProductCategoryFeature | null,
): Promise<ProductCategoryId | null> {
  if (
    requestedId &&
    (requiredFeature === null ||
      (await getCategoryFeature(db, requestedId)) === requiredFeature)
  ) {
    return requestedId;
  }
  if (requiredFeature === null) return null;
  const [root] = await unwrapDb(db)
    .select({ id: productCategory.id })
    .from(productCategory)
    .where(
      and(
        eq(productCategory.feature, requiredFeature),
        notDeleted(productCategory),
      ),
    )
    .orderBy(asc(productCategory.sortOrder), asc(productCategory.name))
    .limit(1);
  return root ? parseEntityId("productCategory", root.id) : null;
}
