/** Locking and staleness of `ProductCatalogEntry` rows (see `product-groups`). */
import type { ProductId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";

/** An entry with this hash is placed again by the next job or daily pass. */
const STALE = "";

/**
 * Serialize every write that decides, removes or merges group membership.
 *
 * Lock order, for every writer: `cubby:money`, this lock, `Product` rows,
 * `Entity` rows, `ProductCatalogEntry` rows. A Product merge or delete takes
 * the first two before it locks a Product. A group write takes no money lock.
 * A Product edit never takes this lock, but already holds its Product when it
 * marks the entry stale. An audit row locks its `Entity`, so a group write
 * calls {@link lockEntryOwners} before it touches the first entry.
 */
export async function lockProductGroups(db: RepositoryQueryInput) {
  await repositoryQueries(db).execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended('product-groups', 0))`,
  );
}

/** One short transaction holding {@link lockProductGroups}. */
export const withProductGroups = <T>(
  db: Database,
  write: (tx: Database) => Promise<T>,
): Promise<T> =>
  repositoryTransactionDatabase(db, async (tx) => {
    await lockProductGroups(tx);
    return write(tx);
  });

/** Take the row locks an entry's foreign key and audit row need, in order. */
export async function lockEntryOwners(
  db: RepositoryQueryInput,
  ids: readonly ProductId[],
) {
  const query = repositoryQueries(db);
  await query.execute(
    sql`SELECT id FROM "Product" WHERE id = ANY(${uuidArrayParam([...ids])}) ORDER BY id FOR KEY SHARE`,
  );
  await query.execute(
    sql`SELECT id FROM "Entity" WHERE id = ANY(${uuidArrayParam([...ids])}) ORDER BY id FOR KEY SHARE`,
  );
}

/** Mark a Product to be placed again, creating the entry that says so. */
export async function markStale(db: RepositoryQueryInput, id: ProductId) {
  await lockEntryOwners(db, [id]);
  await repositoryQueries(db).execute(sql`
    INSERT INTO "ProductCatalogEntry" ("productId", "factsHash")
    VALUES (${id}::uuid, ${STALE})
    ON CONFLICT ("productId") DO UPDATE SET
      "factsHash" = excluded."factsHash", "updatedAt" = now()`);
}

/**
 * Called in the transaction that edits what a placement is decided from. An
 * entry goes stale by its hash; a branded Product without one gets a stale
 * entry, so the daily pass finds it even if the edit's job is lost.
 */
export async function markEditedProducts(
  db: RepositoryQueryInput,
  ids: readonly ProductId[],
) {
  if (!ids.length) return;
  await repositoryQueries(db).execute(sql`
    INSERT INTO "ProductCatalogEntry" ("productId", "factsHash")
    SELECT p.id, ${STALE} FROM "Product" p
    WHERE p.id = ANY(${uuidArrayParam([...ids])})
      AND p."brandId" IS NOT NULL AND ${notDeleted("p")}
    ORDER BY p.id
    ON CONFLICT ("productId") DO NOTHING`);
}
