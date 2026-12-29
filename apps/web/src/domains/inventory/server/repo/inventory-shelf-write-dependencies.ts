import { and, eq, getColumnTable, getTableColumns, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";

import type { DrizzleTransaction } from "~/server/db";
import {
  edgeScopeWhere,
  INCOMING_EDGES,
} from "~/server/db/entity-incoming-edges";
import { notDeleted } from "~/server/db/helpers/predicates";
import { dataExceptionRecord, entityIdentity } from "~/server/db/schema";

import { inventoryShelfHold } from "./inventory-shelf-write-state";

export const inventoryShelfCareStockEdge = new Set([
  "InventoryStockCare.inventoryEntryId",
  "InventoryTagTask.inventoryEntryId",
]);

/** Refuse operations whose inverse cannot restore a dependent record or decision. */
export async function assertInventoryShelfDependenciesClear(
  tx: DrizzleTransaction,
  entity: "product" | "inventory" | "expense" | "task",
  id: string,
  message: string,
  allow: ReadonlySet<string> = new Set(),
) {
  await tx
    .select({ id: entityIdentity.id })
    .from(entityIdentity)
    .where(eq(entityIdentity.id, id))
    .for("update");
  for (const [key, edge] of Object.entries(INCOMING_EDGES[entity])) {
    if (allow.has(key)) continue;
    const column = edge.column as PgColumn;
    const table = getColumnTable<PgTable>(column);
    const { deletedAt } = getTableColumns(table);
    const [reference] = await tx
      .select({ present: sql`1` })
      .from(table)
      .where(
        and(
          eq(column, id),
          edgeScopeWhere(edge),
          deletedAt && notDeleted({ deletedAt }),
        ),
      )
      .limit(1);
    if (reference) throw inventoryShelfHold(message);
  }
  const [exception] = await tx
    .select({ id: dataExceptionRecord.id })
    .from(dataExceptionRecord)
    .where(eq(dataExceptionRecord.entityId, id))
    .limit(1);
  if (exception) throw inventoryShelfHold(message);
}
