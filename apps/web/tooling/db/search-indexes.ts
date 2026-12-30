import { type SQL, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import {
  NAME_TAGS_RANK_INDEX,
  NOTE_TAGS_RANK_INDEX,
  RANK_INDEX_LIMIT,
} from "../../src/server/generic/search/repo/search-tags";
import { retryingLockContention } from "./lock-contention";

const RANKED = sql`WITH (b = '1.0', default_limit = ${sql.raw(`'${RANK_INDEX_LIMIT}'`)})
  WHERE "deletedAt" IS NULL`;
/**
 * The GIN indexes keep deleted documents: PostgreSQL never intersects two
 * indexes that share a partial condition, which searches of several words need.
 */
const SEARCH_INDEXES: ReadonlyArray<
  readonly [name: string, method: SQL, options: SQL]
> = [
  ["SearchDocument_name_tags_gin_idx", sql`gin ("nameTags")`, sql``],
  ["SearchDocument_note_tags_gin_idx", sql`gin ("noteTags")`, sql``],
  [NAME_TAGS_RANK_INDEX, sql`lakebase_bm25 ("nameTags")`, RANKED],
  [NOTE_TAGS_RANK_INDEX, sql`lakebase_bm25 ("noteTags")`, RANKED],
];

/**
 * Build production's tag indexes beside live traffic. The BM25 ones need
 * `lakebase_text`, which only Neon ships, so no migration can declare them; a
 * production database without the extension fails here.
 */
export async function ensureSearchIndexes(
  db: Pick<NodePgDatabase, "execute">,
): Promise<void> {
  await db.execute(sql`CREATE EXTENSION IF NOT EXISTS lakebase_text`);
  for (const [name, method, options] of SEARCH_INDEXES) {
    const index = sql.identifier(name);
    await retryingLockContention(async () => {
      // An interrupted concurrent build leaves an invalid index of that name.
      const invalid = await db.execute<Record<string, unknown>>(
        sql`SELECT 1 FROM pg_index WHERE indexrelid = to_regclass(${`"${name}"`}) AND NOT indisvalid`,
      );
      if (invalid.rows.length)
        await db.execute(sql`DROP INDEX CONCURRENTLY ${index}`);
      await db.execute(sql`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${index}
        ON "SearchDocument" USING ${method} ${options}`);
    });
  }
}
