/**
 * A Run's AI summary, read from the Run's newest `run-summary` Answer whose
 * generation is the Run's current `endedAt`. The Run row stores
 * nothing: a restarted Run that ends again reads empty until its new
 * generation is written, and a model or prompt change never makes a second
 * summary of the same generation current.
 *
 * Kept as literal SQL over `Answer`, like the Location description
 * (`location-ai-description.ts`).
 */
import {
  RUN_SUMMARY_FEATURE_ID,
  runAiSummary,
  type RunAiSummary,
  runSummaryAnalysis,
} from "@cubby/schemas/run-fields";
import { sql } from "drizzle-orm";

import { unwrapDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";

/** The ISO instant a generation names, as `toISOString` writes it. */
const runSummaryGeneration = (endedAt: Date) => endedAt.toISOString();

/** The current summary of each ended Run on a page, by Run id. */
export async function readRunAiSummaries(
  db: Parameters<typeof unwrapDb>[0],
  runs: readonly { id: string; endedAt: Date | null }[],
): Promise<Map<string, RunAiSummary>> {
  const ended = runs.filter(
    (run): run is { id: string; endedAt: Date } => run.endedAt !== null,
  );
  const summaries = new Map<string, RunAiSummary>();
  if (!ended.length) return summaries;
  const rows = await unwrapDb(db).execute<{
    entityId: string;
    model: string;
    text: string | null;
    generation: string | null;
    updatedAt: Date | string;
  }>(sql`SELECT wanted.id AS "entityId", a.model,
    coalesce(a.output->'value'->>${"text"}, a.output->>${"text"}) AS text,
    coalesce(a.output->'value'->>${"generation"}, a.revision->>${"generation"}) AS generation,
    a."createdAt" AS "updatedAt"
    FROM unnest(${uuidArrayParam(ended.map((row) => row.id))}) AS wanted(id)
    JOIN "Answer" a ON a."recordKey" = ${"run:"} || wanted.id::text
    WHERE a.feature = ${RUN_SUMMARY_FEATURE_ID}
    ORDER BY a."createdAt" DESC`);
  const endedAtOf = new Map(ended.map((run) => [run.id, run.endedAt]));
  for (const row of rows.rows) {
    if (summaries.has(row.entityId)) continue;
    const endedAt = endedAtOf.get(row.entityId);
    if (!endedAt) continue;
    const writtenAt = new Date(row.updatedAt);
    // A kernel-era Answer names its generation only in its Ask's input; one
    // written after the Run ended summarizes that ending.
    const result = runSummaryAnalysis.safeParse({
      text: row.text,
      generation:
        row.generation ??
        (writtenAt >= endedAt ? runSummaryGeneration(endedAt) : null),
    });
    if (!result.success) continue;
    if (result.data.generation !== runSummaryGeneration(endedAt)) continue;
    summaries.set(
      row.entityId,
      runAiSummary.parse({
        text: result.data.text,
        model: row.model,
        writtenAt: writtenAt.toISOString(),
      }),
    );
  }
  return summaries;
}
