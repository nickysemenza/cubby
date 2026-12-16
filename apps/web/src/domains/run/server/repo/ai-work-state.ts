import { isMemberStartedRun } from "@cubby/schemas/run-fields";
import { and, eq } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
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

/** Writes a checkpoint only for its current Job generation and live token. */
export async function writeRunningAttemptProgress(
  db: Database,
  runId: RunRow["id"],
  attempt: number,
  set: RunUpdate,
) {
  const execution = currentRunExecution();
  if (
    !execution ||
    execution.runId !== runId ||
    execution.generation !== attempt
  )
    throw new Error("Run checkpoint requires its current execution claim");
  const write = async (target: Database) => {
    const written = await getDb(target)
      .update(run)
      .set(set)
      .where(and(eq(run.id, runId), eq(run.status, "running")))
      .returning({
        id: run.id,
        shortcode: run.shortcode,
        purpose: run.purpose,
        trigger: run.trigger,
      });
    if (written[0]) {
      await checkpointRunWorkProgress(target, written[0].shortcode);
      if (set.endedAt) await queueRunSummary(target, runId);
    }
    if (
      written[0] &&
      (set.status !== undefined ||
        set.endedAt !== undefined ||
        set.startedAt !== undefined)
    )
      await recordChange(target, {
        kind: "source",
        categories: ["run"],
        ringFromBackground: isMemberStartedRun(written[0]),
      });
    return written.length > 0;
  };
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
    return write(tx);
  });
}
