/**
 * An ended Run's AI summary is the `record_analysis` queue job's Answer
 * (ADR 0036): a writer that ends a Run queues it once its transaction
 * commits, so the job reads the ended row.
 */
import type { Database } from "~/server/db";
import { runAfterCommit } from "~/server/db/helpers/core";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

export async function queueRunSummary(
  db: Database,
  runId: string,
  options?: { requireDelivery?: boolean },
): Promise<void> {
  await runAfterCommit(db, async () => {
    const sent = await enqueueBackgroundJob({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "record_analysis",
      entity: "run",
      recordId: runId,
    });
    if (!sent && options?.requireDelivery)
      throw new Error("Could not enqueue the ended Run summary.");
  });
}
