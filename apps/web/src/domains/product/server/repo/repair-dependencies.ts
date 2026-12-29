import type { ProductId } from "@cubby/schemas/identifiers";
import {
  and,
  eq,
  exists,
  getColumns,
  getColumnTable,
  is,
  or,
  sql,
} from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db/database";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import {
  edgeScopeWhere,
  INCOMING_EDGES,
} from "~/server/db/entity-incoming-edges";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense } from "~/server/db/schema";
import { product } from "~/server/generated/identity-storage-tables.gen";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";

/** Bind a fact's inverse to the Product's live uses, including rows that do
 * not change Product.updatedAt. Recomputable projections and the Product's
 * other independently reversible identifiers do not count as uses. */
export async function repairProductUsesDigest(db: Database, id: ProductId) {
  const references = Object.entries(INCOMING_EDGES.product).flatMap(
    ([key, edge]) => {
      if (
        key === "ProductConversionCoverage.productId" ||
        key === "ProductCatalogEntry.productId" ||
        key === "EntityExternalId.entityId"
      )
        return [];
      const table = getColumnTable(edge.column);
      if (!is(table, PgTable))
        throw new Error("Cannot verify Product dependency " + key);
      const row = sql`to_jsonb(${table})`;
      // A line rename leaves its Product link and purchase evidence intact.
      const dependency =
        key === "Expense.productId"
          ? sql`(${row} - ${expense.name.name}::text - ${expense.updatedAt.name}::text)`
          : row;
      return [
        sql`SELECT ${key}::text AS edge,
        encode(sha256(convert_to(${dependency}::text, 'UTF8')), 'hex') AS digest
        FROM ${table} WHERE ${and(eq(edge.column, id), edgeScopeWhere(edge), notDeleted(table))}`,
      ];
    },
  );
  references.push(sql`SELECT 'merged identity'::text AS edge,
    ${entityIdentity.id}::text AS digest FROM ${entityIdentity}
    WHERE ${entityIdentity.mergedIntoId} = ${id}`);
  const { rows } = await repositoryQueries(db).execute<{
    edge: string;
    digest: string;
  }>(sql`${sql.join(references, sql` UNION ALL `)} ORDER BY edge, digest`);
  return sha256CanonicalJson(rows);
}

// Undo owns the original Expense link and its verified cover. A regular
// Product deletion may detach or cascade other rows. Keep the Product if
// any such reference remains, even if it did not touch Product.updatedAt.
// Caller holds the Product lock and has already restored the Expense.
export async function hasRepairProductDependencies(
  db: Database,
  id: ProductId,
  /** Rows the repair wrote with the Product, which are no use of it. */
  own: readonly string[] = [],
) {
  const query = repositoryQueries(db);
  const references = Object.entries(INCOMING_EDGES.product).flatMap(
    ([key, edge]) => {
      if (
        key === "EntityAttachment.entityId" ||
        key === "ProductConversionCoverage.productId" ||
        key === "ProductCatalogEntry.productId"
      )
        return [];
      const table = getColumnTable(edge.column);
      if (!is(table, PgTable))
        throw new Error("Cannot verify Product dependency " + key);
      const { id: row } = getColumns(table);
      return [
        exists(
          query
            .select({ one: sql`1` })
            .from(table)
            .where(
              and(
                eq(edge.column, id),
                edgeScopeWhere(edge),
                notDeleted(table),
                own.length && row
                  ? sql`${row}::text <> ALL(${textArrayParam(own)})`
                  : undefined,
              ),
            ),
        ),
      ];
    },
  );
  // An old code that a merge pointed at this Product still has to open it.
  references.push(
    exists(
      query
        .select({ one: sql`1` })
        .from(entityIdentity)
        .where(eq(entityIdentity.mergedIntoId, id)),
    ),
  );
  const [row] = await query
    .select({ id: product.id })
    .from(product)
    .where(and(eq(product.id, id), or(...references)));
  return Boolean(row);
}
