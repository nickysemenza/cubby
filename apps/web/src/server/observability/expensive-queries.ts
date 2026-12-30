import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { recordExpensiveQueryMetric } from "~/server/observability/analytics-engine";
import { createLogger } from "~/server/observability/log";

const log = createLogger("expensive-queries");

/** 64 MiB of 8 KiB pages per execution. */
const MIN_PAGES_PER_CALL = 8_192;
const MIN_CALLS = 3;
/** Flag at 5% of all pages since the last reset, or 20M pages outright. */
const MIN_SHARE = 0.05;
const MIN_TOTAL_PAGES = 20_000_000;
const MAX_FLAGGED = 10;

const flaggedQuery = z.object({
  queryId: z.string(),
  role: z.string(),
  calls: z.coerce.number(),
  pagesPerCall: z.coerce.number(),
  totalPages: z.coerce.number(),
  share: z.coerce.number(),
  meanMs: z.coerce.number(),
  query: z.string(),
});

/**
 * Statements reading the most shared pages since Postgres last reset its
 * statistics. Counts buffer hits as well as disk reads: a scan repeated from
 * cache costs CPU but no disk reads. Utility statements are left out because
 * `pg_stat_statements` only replaces literals with `$n` in plannable ones.
 */
const expensiveQueriesSql = sql`
  WITH shapes AS (
    SELECT queryid, userid, query, calls, mean_exec_time,
      shared_blks_hit + shared_blks_read AS pages,
      sum(shared_blks_hit + shared_blks_read) OVER () AS all_pages
    FROM pg_stat_statements
    WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND toplevel
  )
  SELECT queryid::text AS "queryId",
    pg_get_userbyid(userid)::text AS role,
    calls::float8 AS calls,
    round(pages::numeric / calls)::float8 AS "pagesPerCall",
    pages::float8 AS "totalPages",
    (pages / all_pages)::float8 AS share,
    mean_exec_time AS "meanMs",
    left(regexp_replace(query, '\\s+', ' ', 'g'), 120) AS query
  FROM shapes
  WHERE calls >= ${MIN_CALLS}
    AND pages >= calls * ${MIN_PAGES_PER_CALL}
    AND (pages >= all_pages * ${MIN_SHARE} OR pages >= ${MIN_TOTAL_PAGES})
    AND query ~* '^\\s*(select|with|insert|update|delete|merge)\\M'
  ORDER BY pages DESC
  LIMIT ${MAX_FLAGGED}`;

/** Log and record each statement expensive enough to hold Neon compute up. */
export async function flagExpensiveQueries(db: Database): Promise<void> {
  const { rows } =
    await repositoryQueries(db).execute<Record<string, unknown>>(
      expensiveQueriesSql,
    );
  for (const flagged of z.array(flaggedQuery).parse(rows)) {
    log.warn("expensive_query_shape", flagged);
    recordExpensiveQueryMetric(flagged);
  }
}
