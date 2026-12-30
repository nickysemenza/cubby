import type { SearchableEntity } from "@cubby/schemas/search";
import { searchableEntitySchema } from "@cubby/schemas/search-types";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  sweepMarker,
  tableDirtyCompute,
} from "~/server/db/derived-compute-names";
import type { derivedWriteOpSchema } from "~/server/db/derived-write-schema";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { namesMakerSql } from "~/server/db/helpers/predicates";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  SEARCH_RESULT_ROLES,
  SEARCH_TABLES,
} from "~/server/generated/search-entities.gen";
import { liveAliasSql } from "~/server/lib/live-row";

/*
 * What reading `SearchDocument` needs. `search-document.ts` writes the rows and
 * loads every entity repository to do it, so a read must not import it.
 */

/** Internal query boundary for the search service's indexed retrieval SQL. */
export async function executeSearchDocumentSql<Schema extends z.ZodType>(
  db: Database | DrizzleTransaction,
  rowSchema: Schema,
  query: SQL,
): Promise<Array<z.output<Schema>>> {
  const result = await unwrapDb(db).execute(query, "objects");
  return z.array(rowSchema).parse(result);
}

/** Schema constants for search SQL; services reach them here, not in db/. */
export const searchEntitySql = (kind: SearchableEntity) =>
  sqlEnumConstant(searchableEntitySchema, kind);

/** Resolve a stored cover key or absolute URL into a public image URL. */
export function resolveSearchCoverUrl(
  coverImageKey: string | null | undefined,
): string | null {
  if (!coverImageKey) return null;
  if (/^https?:\/\//iu.test(coverImageKey)) return coverImageKey;
  return getR2PublicUrl(coverImageKey);
}

const resultRoles: Partial<
  Record<SearchableEntity, "anchor" | "activity" | "place">
> = SEARCH_RESULT_ROLES;

/** How grouped search places a kind's hits, from its entity declaration. */
export const searchResultRole = (entity: SearchableEntity) =>
  resultRoles[entity];

/** Entity ids as rows of one `id` column. */
export const searchIdRowsSql = (ids: readonly string[]): SQL =>
  sql`SELECT unnest(${textArrayParam(ids)})::uuid AS id`;

/** What a `SearchDocument` row stores for display, so no read recomputes it. */
export const storedDisplaySql = (alias: string): SQL => {
  const row = sql.identifier(alias);
  return sql`${row}.emoji, ${row}."coverImageKey", ${row}.facts, ${row}."fieldFacts",
    ${row}."groupProductId"::text AS "groupProductId"`;
};

/**
 * The live Products `wanted` (one `id` column) names, as groups show them, with
 * the size or version group each belongs to.
 */
export const searchGroupProductsSql = (wanted: SQL): SQL => sql`
  SELECT product_document."entityId"::text AS "productId",
    product_entity.shortcode AS id, product_document."entityKind",
    product_document.title, product_document.subtitle, product_document."typeHint",
    ${storedDisplaySql("product_document")},
    product_document."placementSummary",
    CASE WHEN brand.id IS NOT NULL THEN jsonb_build_object(
      'brandId', brand.id, 'groupKey', entry."groupKey",
      'facts', coalesce(entry.facts, '{}'::jsonb)
    ) END AS membership
  FROM (${wanted}) wanted
  JOIN "SearchDocument" product_document
    ON product_document."entityKind" = ${searchEntitySql("product")}
    AND product_document."entityId" = wanted.id
    AND ${liveAliasSql("product_document")}
  JOIN "Entity" product_entity ON product_entity.id = wanted.id
  LEFT JOIN "ProductCatalogEntry" entry
    ON entry."productId" = wanted.id AND entry."groupKey" IS NOT NULL
  LEFT JOIN "Product" p ON p.id = entry."productId" AND ${liveAliasSql("p")}
  LEFT JOIN "Vendor" brand ON brand.id = p."brandId" AND ${namesMakerSql("brand")}
`;

// Typed by the table's vocabulary; its schema module stays out of a search.
const deleteOp: z.infer<typeof derivedWriteOpSchema> = "delete";

/**
 * Captured writes and sweeps that may still add or change a document of these
 * kinds. While any wait, a search without hits cannot say nothing exists.
 */
export const pendingSearchDocumentsSql = (
  entityKinds: readonly SearchableEntity[],
): SQL => sql`(
  SELECT count(*)::integer FROM "DerivedDirtyTarget" pending
  WHERE pending.op <> ${deleteOp} AND pending.compute = ANY(${textArrayParam(
    entityKinds.flatMap((kind) => [
      tableDirtyCompute(SEARCH_TABLES[kind]),
      sweepMarker(`${kind}.searchDocument`),
    ]),
  )})
)`;
