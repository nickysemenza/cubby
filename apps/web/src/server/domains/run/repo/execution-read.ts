import type { RunId } from "@cubby/schemas/identifiers";
import { isMemberStartedRun } from "@cubby/schemas/run-fields";
import { and, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run } from "~/server/db/schema";

async function readExecutionRun(db: Database, runId: RunId) {
  const [current] = await unwrapDb(db)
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

/** Upload work keeps its requester fence after the Run stops. */
export async function readImageWorkRequester(
  db: Database,
  runId: RunId | null,
) {
  const owner = runId ? await readExecutionRun(db, runId) : undefined;
  return {
    cancelled:
      owner?.failureCode === "user_cancelled" ||
      owner?.failureCode === "dispatch_aborted",
    activeRunId: owner?.status === "running" && !owner.retiredAt ? runId : null,
    memberStarted: Boolean(owner && isMemberStartedRun(owner)),
  };
}

/** Queued work can outlive its admitting Run. Active work retains its Run's grant and fence. */
export async function askFundingRun(
  db: Database,
  runId: RunId,
): Promise<RunId | null> {
  const owner = await readExecutionRun(db, runId);
  if (
    owner?.endedAt &&
    owner.trigger !== "ephemeral" &&
    owner.failureCode !== "user_cancelled" &&
    owner.failureCode !== "execution_limit"
  )
    return null;
  assertExecutableRun(owner);
  return runId;
}
