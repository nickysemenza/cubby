import { entitySchema } from "@cubby/schemas/entity";
import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import { garmentSearchTerms } from "@cubby/schemas/garment";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { productColorFamily } from "@cubby/schemas/product-color";
import { sql, and, inArray, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { categoryFeatureSql } from "~/domains/product-category/server/repo/category-feature";
import {
  loadStoredNutritionProducts,
  productNutritionFact,
} from "~/domains/product/server/repo/nutrition-facts";
import { loadProductPlacementFacts } from "~/domains/product/server/repo/quantity-ledger";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import type { Database, DrizzleTransaction } from "~/server/db";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import { categorySummarySql } from "~/server/db/computed/product-category-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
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

/** From the first separator on: the second color of "Olive / White". */
const SECOND_COLOR = String.raw`\s*(\mw/|[/&+,]|\m(and|with)\M).*$`;
const FAMILY_WORDS = String.raw`\m(${[...productColorFamily.options, "Grey"].join("|")})\M`;

// A maker's color name stays searchable. Once somebody decided what color the
// garment is, only the family words in the name stop matching. A cleared second
// color drops out of the name. Probe the latest assignment by slot so a release
// restores them.
function searchableColorwaySql(row: {
  id: SQLWrapper;
  categoryId: SQLWrapper;
  color: SQLWrapper;
  colorFamily: SQLWrapper;
  secondaryColorFamily: SQLWrapper;
}) {
  const decided = (slot: "colorFamily" | "secondaryColorFamily") => sql`(
    SELECT d.kind FROM "Decision" d
    WHERE d.subject = ${recordScopeKey("product", "")} || ${row.id}::text
      AND d.channel = ${"assignment"} AND d.slot = ${slot}
    ORDER BY d.at DESC, d.id DESC
    LIMIT 1
  ) IN (${"set"}, ${"none"})`;
  const kept = sql`CASE
    WHEN ${row.secondaryColorFamily} IS NULL AND ${decided("secondaryColorFamily")}
    THEN NULLIF(btrim(regexp_replace(${row.color}, ${SECOND_COLOR}, '', 'i')), '')
    ELSE ${row.color}
  END`;
  return sql<string | null>`CASE
    WHEN ${row.color} IS NOT NULL AND ${categoryFeatureSql(sql`${row.categoryId}`, "apparel")}
      AND (${row.colorFamily} IS NOT NULL OR ${decided("colorFamily")})
    THEN NULLIF(btrim(regexp_replace(${kept}, ${FAMILY_WORDS}, ' ', 'gi'), ' /&+,-'), '')
    ELSE ${kept}
  END`;
}

// Embedding text also supplies the lexical document body.
export function productSearchBodyColorSql(row: typeof product) {
  return sql<string | null>`NULLIF(concat_ws(', ',
    ${searchableColorwaySql(row)}, ${row.colorFamily}, ${row.secondaryColorFamily}), '')`;
}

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
      color: productSearchBodyColorSql(product),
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
// Keep the source of keywords that need field-specific expansion.
const MAKER_PREFIX = "__cubby_maker__:";
const GARMENT_TYPE_PREFIX = "__cubby_garment_type__:";

export const productSearchKeywordsSql = sql`ARRAY[
  ${MAKER_PREFIX} || ${productBrandNameSql(sql`p."brandId"`)},
  ${searchableColorwaySql(alias(product, "p"))}, p."colorFamily", p."secondaryColorFamily",
  ${GARMENT_TYPE_PREFIX} || p."garmentType"::text
]::text[]`;

function makerSearchTerms(name: string): string[] {
  const words = name.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  // A capitalized word can follow a joined initial, as in QWren.
  const splitInitial = words.replace(/(^| )(\p{L})(?=\p{Lu}\p{Ll})/gu, "$1$2 ");
  return [name, words, splitInitial, words.replaceAll(" ", "")].filter(Boolean);
}

export function normalizeProductSearchKeywords(
  keywords: readonly string[],
): string[] {
  return [
    ...new Set(
      keywords.flatMap((keyword) => {
        if (keyword.startsWith(MAKER_PREFIX)) {
          return makerSearchTerms(keyword.slice(MAKER_PREFIX.length)).flatMap(
            (term) => wasm.product_code_search_terms(term),
          );
        }
        if (keyword.startsWith(GARMENT_TYPE_PREFIX)) {
          const type = keyword.slice(GARMENT_TYPE_PREFIX.length);
          const terms = garmentSearchTerms(type);
          return terms.length > 0 ? terms : [type];
        }
        return wasm.product_code_search_terms(keyword);
      }),
    ),
  ];
}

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
  normalizeKeywords: normalizeProductSearchKeywords,
  // Existing Product and Inventory documents need a full lexical refresh when
  // this vocabulary or garmentSearchTerms changes; row edits refresh via the
  // declared Product and Vendor search inputs.
  document: ({ types, requested, bounded }) => sql`
      SELECT ${entitySchema.enum.product}::text AS "entityKind", p."id"::text AS "entityId", p."shortcode",
        p."name" AS title, ${productBrandNameSql(sql`p."brandId"`)} AS subtitle, ${categorySummarySql(sql`p."categoryId"`)}->>${"name"} AS "typeHint",
        p."aliases" AS aliases,
        COALESCE((SELECT array_agg(pei."externalId") FROM "EntityExternalId" pei
                  WHERE pei."entityId" = p."id" AND (pei."source" = ${GTIN_SOURCE} OR pei."kind" = ${GTIN_KIND}) AND ${notDeleted(alias(searchTableentityExternalId, "pei"))}),
                 ARRAY[]::text[]) || ARRAY[p."model"]::text[] || ${productSearchKeywordsSql} AS keywords
      FROM "Product" p WHERE ${notDeleted(alias(searchTableproduct, "p"))} AND ${entitySchema.enum.product} IN (${types}) AND ${requested?.match({ entity: "product", id: sql`p."id"` }) ?? sql`TRUE`} AND ${bounded(sql`p."createdAt"`)}`,
  embedding: loadEmbeddingText,
  // Both document and embedding only run scalar subqueries over Product rows,
  // so soft deletion alone decides existence.
  liveIds: async (db, ids) => {
    if (ids.length === 0) return [];
    const rows = await unwrapDb(db)
      .select({ id: product.id })
      .from(product)
      .where(
        and(
          notDeleted(product),
          sql`${product.id} = ANY(${uuidArrayParam(ids.map((id) => parseEntityId("product", id)))})`,
        ),
      );
    return rows.map((row) => row.id);
  },
} satisfies SearchReadPort;
