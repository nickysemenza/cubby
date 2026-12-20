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
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import type { Database, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { productCategory } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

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

/** Refuses assigning any ProductCategory marked `groupOnly`. */
export async function assertAssignableProductCategories(
  db: Database | DrizzleTransaction,
  ids: readonly (ProductCategoryId | null | undefined)[],
): Promise<void> {
  const uniqueIds = uniq(
    ids.filter((id): id is ProductCategoryId => id != null),
  );
  if (uniqueIds.length === 0) return;
  const [blocked] = await unwrapDb(db)
    .select({
      name: productCategory.name,
      shortcode: productCategory.shortcode,
    })
    .from(productCategory)
    .where(
      and(
        inArray(productCategory.id, uniqueIds),
        eq(productCategory.groupOnly, true),
        notDeleted(productCategory),
      ),
    )
    .limit(1);
  if (blocked) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Item category ${blocked.name} (${blocked.shortcode}) is group-only and cannot be assigned directly. Choose a child category instead.`,
    );
  }
}

/** Refuses assigning a single ProductCategory marked `groupOnly`. */
export async function assertAssignableProductCategory(
  db: Database | DrizzleTransaction,
  id: ProductCategoryId | null | undefined,
): Promise<void> {
  if (id == null) return;
  await assertAssignableProductCategories(db, [id]);
}

/**
 * Keeps an already-selected compatible descendant. If none was selected (or it
 * belongs to another feature tree), selects the assignable category bound to
 * that feature (skipping `groupOnly` roots so products never land on a group).
 */
export async function resolveProductCategory(
  db: Database | DrizzleTransaction,
  requestedId: ProductCategoryId | null,
  requiredFeature: ProductCategoryFeature | null,
): Promise<ProductCategoryId | null> {
  if (requestedId) {
    await assertAssignableProductCategory(db, requestedId);
    if (
      requiredFeature === null ||
      (await getCategoryFeature(db, requestedId)) === requiredFeature
    ) {
      return requestedId;
    }
  }
  if (requiredFeature === null) return null;
  const [root] = await unwrapDb(db)
    .select({ id: productCategory.id })
    .from(productCategory)
    .where(
      and(
        eq(productCategory.feature, requiredFeature),
        eq(productCategory.groupOnly, false),
        notDeleted(productCategory),
      ),
    )
    .orderBy(asc(productCategory.sortOrder), asc(productCategory.name))
    .limit(1);
  return root ? parseEntityId("productCategory", root.id) : null;
}
