import { sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";

/** Count current kernel field-decision gaps per record. */
export async function loadSuggestionRowCounts(
  db: Database | DrizzleTransaction,
  entity: string,
  ids: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>(ids.map((id) => [id, 0]));
  if (!ids.length) return counts;
  const kernel = await unwrapDb(db).execute<{
    recordId: string;
    count: number;
  }>(sql`
    WITH gaps AS (
      SELECT split_part(s."scopeKey", ':', 2) AS "recordId",
        s."scopeKey" || ':' || coalesce(gap->'actions'->0->>${"field"}, gap::text) AS key
      FROM "ScopeState" s
      CROSS JOIN LATERAL jsonb_array_elements(s.gaps) gap
      WHERE s."scopeKind"=${"fields"}
        AND s."scopeKey"=ANY(${textArrayParam(ids.map((id) => `${entity}:${id}`))})
        AND gap->>${"kind"}=${"decision"}
    ) SELECT "recordId", count(DISTINCT key)::int AS count FROM gaps GROUP BY "recordId"`);
  for (const row of kernel.rows)
    counts.set(row.recordId, (counts.get(row.recordId) ?? 0) + row.count);
  return counts;
}
