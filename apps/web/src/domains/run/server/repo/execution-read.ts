import type { RunId } from "@cubby/schemas/identifiers";
import { isMemberStartedRun } from "@cubby/schemas/run-fields";
import { and, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run } from "~/server/db/schema";

async function readExecutionRun(db: Database, runId: RunId, lock = false) {
  const query = unwrapDb(db)
    .select({
      status: run.status,
      endedAt: run.endedAt,
      failureCode: run.failureCode,
      retiredAt: run.retiredAt,
      trigger: run.trigger,
      purpose: run.purpose,
      cause: run.cause,
    })
    .from(run)
    .where(and(eq(run.id, runId), notDeleted(run)))
    .limit(1);
  const [current] = lock ? await query.for("share") : await query;
  return current;
}

/** {@link assertRunExecutable} over a live Run row the caller already holds locked. */
export function assertExecutableRun<
  T extends Pick<typeof run.$inferSelect, "status" | "retiredAt" | "trigger">,
>(current: T | undefined): T {
  if (!current || current.retiredAt)
    throw new Error("Run is no longer available for paid work.");
  if (
    current.status !== "running" &&
    !(current.trigger === "ephemeral" && current.status === "completed")
  )
    throw new Error("Run is no longer executable.");
  return current;
}

/** Paid work belongs to a live running Run. */
export async function assertRunExecutable(db: Database, runId: RunId) {
  return assertExecutableRun(await readExecutionRun(db, runId));
}

function cancelled(owner: Awaited<ReturnType<typeof readExecutionRun>>) {
  return (
    owner?.status === "cancelled" ||
    owner?.failureCode === "user_cancelled" ||
    owner?.failureCode === "dispatch_aborted"
  );
}

/** A sweep can finish dispatching before its last queued answer arrives. */
export async function fieldWorkStopped(
  db: Database,
  runId: RunId,
  lock = false,
) {
  const owner = await readExecutionRun(db, runId, lock);
  return !owner || !!owner.retiredAt || cancelled(owner);
}

/** Upload work keeps its requester fence after the Run stops. */
export async function readImageWorkRequester(
  db: Database,
  runId: RunId | null,
) {
  const owner = runId ? await readExecutionRun(db, runId) : undefined;
  return {
    cancelled: cancelled(owner),
    activeRunId: owner?.status === "running" && !owner.retiredAt ? runId : null,
    memberStarted: Boolean(owner && isMemberStartedRun(owner)),
  };
}
