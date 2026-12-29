import { entitySchema } from "@cubby/schemas/entity";
import { GTIN_SOURCE } from "@cubby/schemas/external-id";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, and, eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { inventoryAmountSql } from "~/domains/inventory/server/repo/helpers";
import { loadLocationSearchFacts } from "~/domains/location/server/repo/search-read-location";
import { loadAllGtins } from "~/domains/product/server/repo/gtin";
import {
  normalizeProductSearchKeywords,
  productSearchBodyColorSql,
  productSearchKeywordsSql,
} from "~/domains/product/server/repo/search-read-product";
import type { Database, DrizzleTransaction } from "~/server/db";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import { categorySummarySql } from "~/server/db/computed/product-category-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  entityExternalId as searchTableentityExternalId,
  product as searchTableproduct,
  location as searchTablelocation,
  inventoryEntry as searchTableinventoryEntry,
} from "~/server/db/schema";
import { inventoryEntry, location, product } from "~/server/db/schema";
import {
  buildInventoryEmbeddingText,
  buildProductEmbeddingText,
} from "~/server/generic/embedding/repo/semantic/text";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
  SearchReadPort,
} from "~/server/generic/search/repo/search-read-port";
import { liveAliasSql } from "~/server/lib/live-row";

async function loadEmbeddingText(
  db: Database | DrizzleTransaction,
  options: EmbeddingLoadOptions = {},
): Promise<SearchableEntityText[]> {
  const query = unwrapDb(db)
    .select({
      id: inventoryEntry.id,
      amount: inventoryAmountSql,
      locationName: location.name,
      productName: product.name,
      brandName: productBrandNameSql(product.brandId),
      category: sql<
        string | null
      >`${categorySummarySql(sql`${product.categoryId}`)}->>${"name"}`,
      model: product.model,
      size: product.size,
      sizeSystem: product.sizeSystem,
      color: productSearchBodyColorSql(product),
      fit: product.fit,
      materialComposition: product.materialComposition,
      careInstructions: product.careInstructions,
      productId: product.id,
      notes: product.notes,
      aliases: product.aliases,
    })
    .from(inventoryEntry)
    .innerJoin(product, eq(inventoryEntry.productId, product.id))
    .innerJoin(location, eq(inventoryEntry.locationId, location.id))
    .where(
      and(
        notDeleted(inventoryEntry),
        notDeleted(product),
        notDeleted(location),
        options.ids?.length
          ? inArray(
              inventoryEntry.id,
              options.ids.map((id) => parseEntityId("inventory", id)),
            )
          : undefined,
      ),
    );
  const rows =
    options.limit == null ? await query : await query.limit(options.limit);
  const gtins = await loadAllGtins(
    db,
    rows.map((row) => row.productId),
  );

  return rows.map((row) => ({
    entityKind: "inventory",
    entityId: row.id,
    embeddingText: buildInventoryEmbeddingText({
      productText: buildProductEmbeddingText({
        name: row.productName,
        brandName: row.brandName,
        category: row.category,
        model: row.model,
        size: row.size,
        sizeSystem: row.sizeSystem,
        color: row.color,
        fit: row.fit,
        materialComposition: row.materialComposition,
        careInstructions: row.careInstructions,
        gtins: gtins.get(row.productId) ?? [],
        notes: row.notes,
        aliases: row.aliases,
      }),
      locationPath: row.locationName,
      amount: row.amount,
    }),
  }));
}
export const inventorySearch = {
  productGrouping: {
    role: "anchor",
    productId: (candidateId) => sql`(
            SELECT ie."productId"
            FROM "InventoryEntry" ie
            JOIN "Product" p ON p.id = ie."productId" AND ${liveAliasSql("p")}
            WHERE ie.id = ${candidateId} AND ${liveAliasSql("ie")}
    )`,
  },
  facts: loadLocationSearchFacts,
  normalizeKeywords: normalizeProductSearchKeywords,
  document: ({ types, requested, bounded }) => sql`
      SELECT ${entitySchema.enum.inventory}, ie."id"::text, ie."shortcode", p."name", l."name", ${categorySummarySql(sql`p."categoryId"`)}->>${"name"}, p."aliases",
        ARRAY[l."name"::text, l."type"::text] || ${productSearchKeywordsSql} ||
        COALESCE((SELECT array_agg(pei."externalId") FROM "EntityExternalId" pei
                  WHERE pei."entityId" = p."id" AND pei."source" = ${GTIN_SOURCE} AND ${notDeleted(alias(searchTableentityExternalId, "pei"))}),
                 ARRAY[]::text[])
      FROM "InventoryEntry" ie JOIN "Product" p ON p."id" = ie."productId" AND ${notDeleted(alias(searchTableproduct, "p"))} JOIN "Location" l ON l."id" = ie."locationId" AND ${notDeleted(alias(searchTablelocation, "l"))}
      WHERE ${notDeleted(alias(searchTableinventoryEntry, "ie"))} AND ${entitySchema.enum.inventory} IN (${types}) AND ${requested?.match({ entity: "inventory", id: sql`ie."id"` }) ?? sql`TRUE`} AND ${bounded(sql`ie."createdAt"`)}`,
  embedding: loadEmbeddingText,
  // Matches the live Product and Location inner joins in both `document` and `embedding`.
  liveIds: async (db, ids) => {
    if (ids.length === 0) return [];
    const rows = await unwrapDb(db)
      .select({ id: inventoryEntry.id })
      .from(inventoryEntry)
      .innerJoin(
        product,
        and(eq(inventoryEntry.productId, product.id), notDeleted(product)),
      )
      .innerJoin(
        location,
        and(eq(inventoryEntry.locationId, location.id), notDeleted(location)),
      )
      .where(
        and(
          notDeleted(inventoryEntry),
          sql`${inventoryEntry.id} = ANY(${uuidArrayParam(ids.map((id) => parseEntityId("inventory", id)))})`,
        ),
      );
    return rows.map((row) => row.id);
  },
} satisfies SearchReadPort;
