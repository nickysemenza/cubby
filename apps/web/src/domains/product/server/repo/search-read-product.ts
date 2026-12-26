import { entitySchema } from "@cubby/schemas/entity";
import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, and, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  loadStoredNutritionProducts,
  productNutritionFact,
} from "~/domains/product/server/repo/nutrition-facts";
import { loadProductPlacementFacts } from "~/domains/product/server/repo/quantity-ledger";
import type { Database, DrizzleTransaction } from "~/server/db";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import { categorySummarySql } from "~/server/db/computed/product-category-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityExternalId as searchTableentityExternalId,
  product as searchTableproduct,
} from "~/server/db/schema";
import { product } from "~/server/db/schema";
import { buildProductEmbeddingText } from "~/server/generic/embedding/repo/semantic/text";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
  SearchReadPort,
} from "~/server/generic/search/repo/search-read-port";
import { liveAliasSql } from "~/server/lib/live-row";
import { wasm, wasmServerFormat } from "~/server/wasm";

async function loadEmbeddingText(
  db: Database | DrizzleTransaction,
  options: EmbeddingLoadOptions = {},
): Promise<SearchableEntityText[]> {
  const query = unwrapDb(db)
    .select({
      id: product.id,
      name: product.name,
      model: product.model,
      size: product.size,
      sizeSystem: product.sizeSystem,
      color: product.color,
      fit: product.fit,
      materialComposition: product.materialComposition,
      careInstructions: product.careInstructions,
      notes: product.notes,
      aliases: product.aliases,
      brandName: productBrandNameSql(product.brandId).as("brandName"),
      category: sql<
        string | null
      >`${categorySummarySql(sql`${product.categoryId}`)}->>${"name"}`.as(
        "category",
      ),
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        options.ids?.length
          ? inArray(
              product.id,
              options.ids.map((id) => parseEntityId("product", id)),
            )
          : undefined,
      ),
    )
    .$dynamic();
  const rows = await (options.limit === undefined
    ? query
    : query.limit(options.limit));
  return rows.map((row) => ({
    entityKind: "product",
    entityId: row.id,
    embeddingText: buildProductEmbeddingText(row),
  }));
}
export const productCodeKeywords = (keywords: readonly string[]): string[] => [
  ...new Set(
    keywords.flatMap((keyword) => wasm.product_code_search_terms(keyword)),
  ),
];

export const productSearch = {
  productGrouping: {
    role: "anchor",
    productId: (candidateId) => sql`(
            SELECT p.id FROM "Product" p
            WHERE p.id = ${candidateId} AND ${liveAliasSql("p")}
    )`,
  },
  facts: async (db, refs) => {
    const productIds = refs.map(({ entityId }) =>
      parseEntityId("product", entityId),
    );
    const [stock, products] = await Promise.all([
      loadProductPlacementFacts(db, productIds),
      loadStoredNutritionProducts(db, { productIds }),
    ]);
    const facts = new Map<string, string[]>(
      Array.from(stock, ([id, placement]) => [
        id,
        [
          placement.primaryPlacement.path,
          ...(placement.onHandUnits === null
            ? []
            : [
                `${wasmServerFormat.format_number(placement.onHandUnits)} on hand`,
              ]),
        ],
      ]),
    );
    for (const row of products) {
      const nutrition = productNutritionFact(row);
      if (nutrition)
        facts.set(row.rowId, [...(facts.get(row.rowId) ?? []), nutrition]);
    }
    return facts;
  },
  normalizeKeywords: productCodeKeywords,
  document: ({ types, requested, bounded }) => sql`
      SELECT ${entitySchema.enum.product}::text AS "entityKind", p."id"::text AS "entityId", p."shortcode",
        p."name" AS title, ${productBrandNameSql(sql`p."brandId"`)} AS subtitle, ${categorySummarySql(sql`p."categoryId"`)}->>${"name"} AS "typeHint",
        p."aliases" AS aliases,
        COALESCE((SELECT array_agg(pei."externalId") FROM "EntityExternalId" pei
                  WHERE pei."entityId" = p."id" AND (pei."source" = ${GTIN_SOURCE} OR pei."kind" = ${GTIN_KIND}) AND ${notDeleted(alias(searchTableentityExternalId, "pei"))}),
                 ARRAY[]::text[]) || ARRAY[p."model", ${productBrandNameSql(sql`p."brandId"`)}]::text[] AS keywords
      FROM "Product" p WHERE ${notDeleted(alias(searchTableproduct, "p"))} AND ${entitySchema.enum.product} IN (${types}) AND ${requested?.match({ entity: "product", id: sql`p."id"` }) ?? sql`TRUE`} AND ${bounded(sql`p."createdAt"`)}`,
  embedding: loadEmbeddingText,
} satisfies SearchReadPort;
