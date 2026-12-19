import type { ProductId } from "@cubby/schemas/identifiers";
import { and, eq, exists, getColumnTable, is, or, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db/database";
import {
  edgeScopeWhere,
  INCOMING_EDGES,
} from "~/server/db/entity-incoming-edges";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { product } from "~/server/generated/identity-storage-tables.gen";

// Undo owns the original Expense link and its verified cover. A regular
// Product deletion may detach or cascade other rows. Keep the Product if
// any such reference remains, even if it did not touch Product.updatedAt.
// Caller holds the Product lock and has already restored the Expense.
export async function hasRepairProductDependencies(
  db: Database,
  id: ProductId,
) {
  const query = repositoryQueries(db);
  const references = Object.entries(INCOMING_EDGES.product).flatMap(
    ([key, edge]) => {
      if (
        key === "EntityAttachment.entityId" ||
        key === "ProductConversionCoverage.productId"
      )
        return [];
      const table = getColumnTable(edge.column);
      if (!is(table, PgTable))
        throw new Error("Cannot verify Product dependency " + key);
      return [
        exists(
          query
            .select({ one: sql`1` })
            .from(table)
            .where(
              and(eq(edge.column, id), edgeScopeWhere(edge), notDeleted(table)),
            ),
        ),
      ];
    },
  );
  const [row] = await query
    .select({ id: product.id })
    .from(product)
    .where(and(eq(product.id, id), or(...references)));
  return Boolean(row);
}
