import type { Amount } from "@cubby/schemas/codec";
import type { ActorContext } from "@cubby/schemas/context";
/**
 * Reads and writes specific to a location sweep.
 *
 * Kept apart from `crud.ts` because the sweep's two primitives have no other
 * caller and one deliberately narrow contract each: stock-only facts, and a
 * verification stamp that never touches the amount.
 */
import type {
  InventoryId,
  InventoryShortcode,
  LocationId,
  LocationShortcode,
  ProductId,
  ProductShortcode,
} from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, inArray, ne, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
import { stockOnly } from "~/server/db/computed/inventory-placement";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { amountFromColumns } from "~/server/db/helpers/transform";
import { getRelationalDb } from "~/server/db/relational";
import { inventoryEntry } from "~/server/db/schema";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

/**
 * Both id forms travel together on purpose: the planner and the wire speak
 * shortcodes, while the writes that follow need the uuids. Re-resolving one
 * from the other afterwards would be a second query per scan, on the hot path.
 *
 * The uuid is `entityId`, never `id`. Reusing `id` for it would make
 * `row.location.id` a uuid here and a shortcode on the wire — the same key
 * meaning two id-spaces, which is exactly the confusion the branded types
 * exist to prevent from compiling.
 */
export interface ProductStockRow {
  entityId: InventoryId;
  id: InventoryShortcode;
  amount: Amount;
  location: { entityId: LocationId; id: LocationShortcode; name: string };
}

/**
 * Live STOCK rows matching `where`, with their locations, oldest first.
 *
 * Stock-only is the whole point, and it is enforced here rather than left to
 * the caller: `loadProductInventoryEntries` returns both populations, so a
 * consumer that reached for it would happily offer to move a faucet out of the
 * wall it is plumbed into.
 */
const liveStockRows = async (
  db: Database,
  where: SQL,
): Promise<(ProductStockRow & { productId: ProductShortcode })[]> => {
  const rows = await getRelationalDb(db).query.inventoryEntry.findMany({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(where, stockOnly(), notDeleted(inventoryEntry)),
        ),
    },
    orderBy: (table: PgTable) =>
      [inventoryEntry.createdAt]
        .flat()
        .map((value) => relationalSql(table, value)),
    with: { location: true, product: { columns: { shortcode: true } } },
  });

  return rows
    .filter((row) => row.location && !row.location.deletedAt)
    .map((row) => ({
      entityId: row.id,
      id: parseShortcodeFor("inventory", row.shortcode),
      productId: parseShortcodeFor("product", row.product.shortcode),
      amount: amountFromColumns(row),
      location: {
        entityId: row.location.id,
        id: parseShortcodeFor("location", row.location.shortcode),
        name: row.location.name,
      },
    }));
};

/** Every live stock row for a product. */
export const getProductStockRows = (
  db: Database,
  productId: ProductId,
): Promise<ProductStockRow[]> =>
  liveStockRows(db, eq(inventoryEntry.productId, productId));

/**
 * Stock rows held at other locations by the products stocked at `locationId`,
 * so a recount can offer to move them without a request per scan.
 */
export const getStockElsewhere = (db: Database, locationId: LocationId) => {
  const stockedHere = getDb(db)
    .select({ productId: inventoryEntry.productId })
    .from(inventoryEntry)
    .where(
      and(
        eq(inventoryEntry.locationId, locationId),
        stockOnly(),
        notDeleted(inventoryEntry),
      ),
    );
  return liveStockRows(
    db,
    and(
      ne(inventoryEntry.locationId, locationId),
      inArray(inventoryEntry.productId, stockedHere),
    )!,
  );
};

/**
 * Record that a row was seen on its shelf. Stamps `verifiedAt` and nothing
 * else — a sweep observes presence, it does not count units, so re-sweeping a
 * correct shelf must leave every amount untouched.
 */
export const markInventoryEntryVerified = async (
  db: Database,
  id: InventoryId,
  actor: ActorContext,
): Promise<void> =>
  withTransaction(db, async (tx) => {
    await tx
      .update(inventoryEntry)
      .set({ verifiedAt: new Date() })
      .where(and(eq(inventoryEntry.id, id), notDeleted(inventoryEntry)));

    await logAuditEntry(tx, actor, {
      entityKind: "inventory",
      entityId: id,
      action: "update",
    });
  });

/**
 * Re-read specific stock rows by shortcode, dropping any that no longer exist.
 *
 * The sweep's commit path needs this because a full move onto an existing
 * destination row hard-deletes its source: strays queued minutes earlier can
 * legitimately be gone by the time the batch runs, and a missing row is a skip
 * rather than a failed batch.
 */
export const getLiveStockRowsByIds = async (
  db: Database,
  shortcodes: readonly InventoryShortcode[],
): Promise<ProductStockRow[]> => {
  if (shortcodes.length === 0) return [];

  return liveStockRows(db, inArray(inventoryEntry.shortcode, [...shortcodes]));
};
