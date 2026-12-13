import {
  parseShortcodeFor,
  type LocationId,
  type ProductId,
  type ProductShortcode,
} from "@cubby/schemas/identifiers";
/**
 * Product analytics operations.
 * Category distribution, duplicate detection, and backfill operations.
 */
import type { RawProductCategorySummary } from "@cubby/schemas/product-category-fields";
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  isNotNull,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
import {
  productBrandNameSql,
  productBrandCodeSql,
} from "~/server/db/computed/product-brand-sql";
import { categorySummarySql } from "~/server/db/computed/product-category-sql";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import { entityExternalId, product } from "~/server/db/schema";
import { productHasDisplayableImageSql } from "~/server/domains/image/repo/image-displayability";
import {
  loadPrimaryGtins,
  productHasAnyGtin,
} from "~/server/domains/product/repo/gtin";
import { activeExceptionSql } from "~/server/generic/data-quality/repo/sql";

export const findDuplicateUniqueProducts = async (
  db: Database,
  { excludeLocationId }: { excludeLocationId?: LocationId } = {},
) => {
  const duplicates = await getRelationalDb(db).query.product.findMany({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(eq(product.expectedQuantity, 1), notDeleted(product)),
        ),
    },
    extras: {
      brandName: (table: PgTable) =>
        relationalSql(
          table,
          productBrandNameSql(product.brandId).as("brandName"),
        ),
      brandCode: (table: PgTable) =>
        relationalSql(
          table,
          productBrandCodeSql(product.brandId).as("brandCode"),
        ),
      category: (table: PgTable) =>
        relationalSql(
          table,
          categorySummarySql(sql`${product.categoryId}`).as("category"),
        ),
    },
    with: {
      inventoryEntry: {
        with: {
          location: true,
        },
      },
    },
  });

  return duplicates.filter((prod) => {
    if (prod.inventoryEntry.length <= 1) return false;
    if (
      excludeLocationId &&
      prod.inventoryEntry.some(
        (entry) => entry.location.id === excludeLocationId,
      )
    ) {
      return false;
    }
    return true;
  });
};

// `activeExceptionSql` is null for a check that cannot be excepted; a
// `product_image` exception is declared, so the COALESCE only satisfies types.
const noActiveImageException = (): SQL =>
  sql`NOT COALESCE(${activeExceptionSql("product", "product_image", product)}, false)`;

export const findProductsWithNoImages = async (
  db: Database,
  { excludeIngredients = false } = {},
): Promise<
  Array<{
    id: ProductId;
    shortcode: string;
    name: string;
    brandName: string | null;
    primaryGtin: string | null;
  }>
> => {
  const dbClient = getDb(db);

  const conditions = [notDeleted(product)];
  if (excludeIngredients) {
    conditions.push(isNull(product.ingredientId));
  }

  // A product whose recorded `product_image` exception is still active has
  // a documented dead end; the backfill must not re-research it every sweep.
  const results = await dbClient
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      brandName: productBrandNameSql(product.brandId),
    })
    .from(product)
    .where(
      and(
        ...conditions,
        sql`NOT ${productHasDisplayableImageSql(product.id)}`,
        noActiveImageException(),
      ),
    );

  // The barcode is what the image backfill looks the product up BY, so it is
  // carried on the row rather than re-fetched per candidate downstream.
  const gtins = await loadPrimaryGtins(
    db,
    results.map((row) => row.id),
  );
  return results.map((row) => ({
    ...row,
    primaryGtin: gtins.get(row.id) ?? null,
  }));
};

/**
 * Scalar counterpart of the Maintenance card's barcode-backed image backfill
 * candidate list. The action still loads presenter rows through
 * {@link findProductsWithNoImages}; its always-on count must not ship each
 * product and GTIN across the connection merely to return a number.
 */
export const countProductsWithNoImagesWithGtin = async (
  db: Database,
): Promise<number> => {
  const dbClient = getDb(db);
  const [row] = await dbClient
    .select({ count: count() })
    .from(product)
    .where(
      and(
        notDeleted(product),
        isNull(product.ingredientId),
        productHasAnyGtin(),
        sql`NOT ${productHasDisplayableImageSql(product.id)}`,
        noActiveImageException(),
      ),
    );
  return row?.count ?? 0;
};

export const getProductExternalIdSourceOptions = async (
  db: Database,
): Promise<Array<{ source: string; count: number }>> =>
  getDb(db)
    .select({
      source: entityExternalId.source,
      count: countDistinct(entityExternalId.entityId),
    })
    .from(entityExternalId)
    .innerJoin(product, eq(product.id, entityExternalId.entityId))
    .where(and(notDeleted(entityExternalId), notDeleted(product)))
    .groupBy(entityExternalId.source)
    .orderBy(
      desc(countDistinct(entityExternalId.entityId)),
      entityExternalId.source,
    );

export const getCategoryDistribution = async (
  db: Database,
): Promise<
  Array<{
    category: RawProductCategorySummary | null;
    productCount: number;
    locations: Array<{ id: string; name: string; count: number }>;
  }>
> => {
  const dbClient = getDb(db);

  const productsWithInventory = await getRelationalDb(
    dbClient,
  ).query.product.findMany({
    where: {
      RAW: (table: PgTable) => relationalSql(table, notDeleted(product)),
    },
    columns: {
      id: true,
      categoryId: true,
    },
    extras: {
      brandName: (table: PgTable) =>
        relationalSql(
          table,
          productBrandNameSql(product.brandId).as("brandName"),
        ),
      brandCode: (table: PgTable) =>
        relationalSql(
          table,
          productBrandCodeSql(product.brandId).as("brandCode"),
        ),
      category: (table: PgTable) =>
        relationalSql(
          table,
          categorySummarySql(sql`${product.categoryId}`).as("category"),
        ),
    },
    with: {
      inventoryEntry: {
        columns: {},
        with: {
          location: {
            columns: {
              id: true,
              name: true,
            },
          },
        },
      },
    },
  });

  const categoryMap = new Map<
    string | null,
    {
      category: RawProductCategorySummary | null;
      productCount: number;
      locationCounts: Map<string, { id: string; name: string; count: number }>;
    }
  >();

  for (const prod of productsWithInventory) {
    const cat = prod.category?.id ?? null;

    if (!categoryMap.has(cat)) {
      categoryMap.set(cat, {
        category: prod.category,
        productCount: 0,
        locationCounts: new Map(),
      });
    }

    const catData = categoryMap.get(cat)!;
    catData.productCount++;

    for (const entry of prod.inventoryEntry) {
      const loc = entry.location;
      const existing = catData.locationCounts.get(loc.id);
      if (existing) {
        existing.count++;
      } else {
        catData.locationCounts.set(loc.id, {
          id: loc.id,
          name: loc.name,
          count: 1,
        });
      }
    }
  }

  const result: Array<{
    category: RawProductCategorySummary | null;
    productCount: number;
    locations: Array<{ id: string; name: string; count: number }>;
  }> = [];

  for (const data of categoryMap.values()) {
    const locations = Array.from(data.locationCounts.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    result.push({
      category: data.category,
      productCount: data.productCount,
      locations,
    });
  }

  result.sort((a, b) => b.productCount - a.productCount);

  return result;
};

/** Live products with a recorded empty weight (`tareGrams`) or working capacity (`usableCapacityMl`). */
export const getKitchenEquipmentProducts = async (
  db: Database,
): Promise<
  Array<{
    id: ProductShortcode;
    name: string;
    tareGrams: number | null;
    usableCapacityMl: number | null;
  }>
> => {
  const rows = await getDb(db)
    .select({
      shortcode: product.shortcode,
      name: product.name,
      tareGrams: product.tareGrams,
      usableCapacityMl: product.usableCapacityMl,
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        or(isNotNull(product.tareGrams), isNotNull(product.usableCapacityMl)),
      ),
    )
    .orderBy(asc(product.name));
  return rows.map((row) => ({
    id: parseShortcodeFor("product", row.shortcode),
    name: row.name,
    tareGrams: row.tareGrams,
    usableCapacityMl: row.usableCapacityMl,
  }));
};
