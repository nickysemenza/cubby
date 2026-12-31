import { hostedRunExecutionProgress } from "@cubby/schemas/mailbox-research";
import { isMemberStartedRun } from "@cubby/schemas/run-fields";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run } from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  assertWorkflowEffect,
  currentRunExecution,
} from "~/server/workflows/runs/execution";

import { queueRunSummary } from "./run-summary-job";
import { checkpointRunWorkProgress } from "./work-progress";
export type RunRow = typeof run.$inferSelect;
type RunUpdate = PgUpdateSetSource<typeof run>;

export async function readRun(
  db: Database,
  runId: RunRow["id"],
  { live = false }: { live?: boolean } = {},
): Promise<RunRow | undefined> {
  const [row] = await getDb(db)
    .select()
    .from(run)
    .where(and(eq(run.id, runId), live ? notDeleted(run) : undefined));
  return row;
}

/**
 * Replaces a Run's checkpoint but keeps its hosted execution metadata, read
 * from the row being written: a member may promote the Run while its step works.
 */
export const replaceRunCheckpointSql = (
  checkpoint: Record<string, unknown>,
): SQL => sql`${JSON.stringify(checkpoint)}::jsonb || coalesce((
  SELECT jsonb_object_agg(kept.key, kept.value)
  FROM jsonb_each(${run.progress}) kept
  WHERE kept.key = ANY(${textArrayParam(Object.keys(hostedRunExecutionProgress.shape))})
), '{}'::jsonb)`;

/** Writes a checkpoint only for its current Job generation and live token. */
export async function writeRunningAttemptProgress(
  db: Database,
  runId: RunRow["id"],
  attempt: number,
  set: RunUpdate,
  /** Rechecked under the Run lock, beside the claim. */
  where?: SQL,
) {
  const execution = currentRunExecution();
  if (
    !execution ||
    execution.runId !== runId ||
    execution.generation !== attempt
  )
    throw new Error("Run checkpoint requires its current execution claim");
  return withTransactionDatabase(db, async (tx) => {
    // Under READ COMMITTED an UPDATE that waits on the Run row rechecks only that
    // row, not its NOT EXISTS subquery. Taking the lock first gives the guarded
    // UPDATE a fresh snapshot that sees work discovery committed under the lock.
    await getDb(tx)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.id, runId))
      .for("no key update");
    await assertWorkflowEffect(tx);
    const [written] = await getDb(tx)
      .update(run)
      .set(set)
      .where(and(eq(run.id, runId), eq(run.status, "running"), where))
      .returning({
        id: run.id,
        shortcode: run.shortcode,
        purpose: run.purpose,
        trigger: run.trigger,
      });
    if (!written) return false;
    await checkpointRunWorkProgress(tx, written.shortcode);
    if (set.endedAt) await queueRunSummary(tx, runId);
    if (
      set.status !== undefined ||
      set.endedAt !== undefined ||
      set.startedAt !== undefined
    )
      await recordChange(tx, {
        kind: "source",
        categories: ["run"],
        ringFromBackground: isMemberStartedRun(written),
      });
    return true;
  });
}
