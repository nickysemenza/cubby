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
 * Stop a deploy whose Workers would rank with indexes that are not there: a
 * ranked query names its index and fails without it. `db:migrate` calls this
 * for the production target only, so local databases and CI, which have no
 * `lakebase_text`, never reach it.
 */
export async function assertSearchReady(
  db: Pick<NodePgDatabase, "execute">,
): Promise<void> {
  const missing = async (problems: SQL) =>
    (await db.execute<{ problem: string }>(problems)).rows.map(
      (row) => row.problem,
    );
  const names = SEARCH_INDEXES.map(([name]) => sql`(${name})`);
  const problems = await missing(sql`
    SELECT 'extension lakebase_text' AS problem
    WHERE NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'lakebase_text')
    UNION ALL
    SELECT 'index ' || wanted.name FROM (VALUES ${sql.join(names, sql`, `)}) AS wanted(name)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_index
      WHERE indexrelid = to_regclass(quote_ident(wanted.name)) AND indisvalid
    )`);
  problems.push(
    ...(await missing(sql`
      SELECT 'tags of some documents' AS problem WHERE EXISTS (
        SELECT 1 FROM "SearchDocument"
        WHERE "deletedAt" IS NULL AND ("nameTags" IS NULL OR "noteTags" IS NULL)
      )`)),
  );
  if (problems.length)
    throw new Error(
      `Search is not ready to rank with Lakebase; missing: ${problems.join(", ")}. Run db:migrate --target=production --after-deploy, then deploy again.`,
    );
}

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
