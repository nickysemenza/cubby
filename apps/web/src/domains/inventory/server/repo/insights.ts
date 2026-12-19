import {
  locationShortcode,
  productCategoryShortcode,
} from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";

import { HOUSEHOLD_TIMEZONE } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  inventoryEntry,
  location,
  product,
  productCategory,
} from "~/server/db/schema";
import { storedDerivedSql } from "~/server/generic/derived/repo/read";

/** Current stock by entry creation month. Repricing and moves change these
 * cohorts, so they must never be presented as historical balances. */
export function inventoryInsights(db: Database) {
  const month = sql<string>`to_char(${inventoryEntry.createdAt} AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE}, 'YYYY-MM')`;
  const valuation = storedDerivedSql(
    "inventory",
    "valuation",
    inventoryEntry.id,
  );
  return getDb(db)
    .select({
      month,
      entries: sql<number>`count(*)::int`,
      valuation: sql<number | null>`sum((${valuation})::double precision)`,
      unvalued: sql<number>`count(*) filter (where ${valuation} is null)::int`,
      // A location with a single remaining unit is observable. Weight and
      // volume have no comparable threshold.
      lastUnit: sql<number>`count(*) filter (where ${inventoryEntry.amountUnit} = 'each' and ${inventoryEntry.amountValue} = 1)::int`,
    })
    .from(inventoryEntry)
    .where(
      and(notDeleted(inventoryEntry), eq(inventoryEntry.placement, "stock")),
    )
    .groupBy(sql`1`)
    .orderBy(sql`1`);
}

/** Current stock aggregated by exact `(Location, ProductCategory)` for matrix rollups. */
export async function inventoryLocationCategoryMatrix(db: Database) {
  const valuation = storedDerivedSql(
    "inventory",
    "valuation",
    inventoryEntry.id,
  );
  const rows = await getDb(db)
    .select({
      locationId: location.shortcode,
      productCategoryId: productCategory.shortcode,
      entries: sql<number>`count(*)::int`,
      valuation: sql<number | null>`sum((${valuation})::double precision)`,
      unvalued: sql<number>`count(*) filter (where ${valuation} is null)::int`,
    })
    .from(inventoryEntry)
    .innerJoin(
      location,
      and(eq(inventoryEntry.locationId, location.id), notDeleted(location)),
    )
    .innerJoin(
      product,
      and(eq(inventoryEntry.productId, product.id), notDeleted(product)),
    )
    .leftJoin(
      productCategory,
      and(
        eq(product.categoryId, productCategory.id),
        notDeleted(productCategory),
      ),
    )
    .where(
      and(notDeleted(inventoryEntry), eq(inventoryEntry.placement, "stock")),
    )
    .groupBy(location.shortcode, productCategory.shortcode);

  return rows.map((row) => ({
    locationId: locationShortcode.parse(row.locationId),
    productCategoryId: row.productCategoryId
      ? productCategoryShortcode.parse(row.productCategoryId)
      : null,
    entries: row.entries,
    valuation: row.valuation,
    unvalued: row.unvalued,
  }));
}
