import type { RunId } from "@cubby/schemas/identifiers";
import { and, eq, gte, inArray, sql } from "drizzle-orm";

import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import type { Database, DrizzleTransaction } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/schema";
import { answer } from "~/server/db/tables/field-provenance";

/**
 * Persisted field-suggestion Answer counts per Run.
 * Bounds `createdAt` by the earliest selected `Run.createdAt` (minus 60s skew)
 * so Postgres scans `Answer_feature_idx` instead of ignoring `askId IS NULL` rows.
 */
export async function runFieldAnswerCounts(
  db: Database | DrizzleTransaction,
  runIds: readonly RunId[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (!runIds.length) return counts;
  const earliestCreatedAt = sql<Date>`(SELECT min(${run.createdAt}) - interval '60 seconds' FROM ${run} WHERE ${inArray(run.id, runIds)})`;
  const rows = await repositoryQueries(db)
    .select({
      runId: answer.runId,
      count: sql<number>`count(*)::int`,
    })
    .from(answer)
    .where(
      and(
        eq(answer.feature, FIELD_SUGGESTION_FEATURE.feature),
        gte(answer.createdAt, earliestCreatedAt),
        inArray(answer.runId, runIds),
      ),
    )
    .groupBy(answer.runId);
  for (const row of rows) {
    if (row.runId) counts.set(row.runId, row.count);
  }
  return counts;
}

/** The field Answers a Sweep's `fields` jobs stored for this Run. */
export async function runFieldAnswerCount(
  db: Database,
  runId: RunId,
): Promise<number> {
  return (await runFieldAnswerCounts(db, [runId])).get(runId) ?? 0;
}
