import { entitySchema } from "@cubby/schemas/entity";
import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, and, inArray } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { alias } from "drizzle-orm/pg-core";

import type { Database, DrizzleTransaction } from "~/server/db";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import { categorySummarySql } from "~/server/db/computed/product-category-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import {
  entityExternalId as searchTableentityExternalId,
  product as searchTableproduct,
} from "~/server/db/schema";
import { product } from "~/server/db/schema";
import { loadProductPlacementFacts } from "~/server/domains/product/repo/quantity-ledger";
import { withOptionalLimit } from "~/server/generic/embedding/repo/embedding-load-options";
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
  const queryConfig = withOptionalLimit(
    {
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(
              notDeleted(product),
              options.ids?.length
                ? inArray(
                    product.id,
                    options.ids.map((id) => parseEntityId("product", id)),
                  )
                : undefined,
            ),
          ),
      },
      extras: {
        brandName: (table: PgTable) =>
          relationalSql(
            table,
            productBrandNameSql(product.brandId).as("brandName"),
          ),
        category: (table: PgTable) =>
          relationalSql(
            table,
            sql<
              string | null
            >`${categorySummarySql(sql`${product.categoryId}`)}->>${"name"}`.as(
              "category",
            ),
          ),
      },
      columns: {
        id: true,
        name: true,
        model: true,
        notes: true,
        aliases: true,
      },
    },
    options.limit,
  );
  const rows = await getRelationalDb(db).query.product.findMany(queryConfig);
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
    const stock = await loadProductPlacementFacts(
      db,
      refs.map(({ entityId }) => parseEntityId("product", entityId)),
    );
    return new Map(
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
