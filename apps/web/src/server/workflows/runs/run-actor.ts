import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
  type HostedRunStepPurpose,
} from "~/server/worker/background-jobs";

/**
 * Enqueue an idempotent direct `run_step` job onto `BACKGROUND_QUEUE` after a
 * Postgres Run state transition commits.
 */
export async function startOrResumeRunActor(input: {
  runId: string;
  purpose: HostedRunStepPurpose;
  runAfterMs?: number;
  reason?: string;
  preferStart?: boolean;
}): Promise<void> {
  const delaySeconds =
    input.runAfterMs !== undefined && input.runAfterMs > Date.now()
      ? Math.ceil((input.runAfterMs - Date.now()) / 1_000)
      : undefined;
  await enqueueBackgroundJob(
    {
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "run_step",
      runId: input.runId,
      purpose: input.purpose,
      reason: input.reason ?? (input.preferStart ? "start" : "resume"),
    },
    delaySeconds !== undefined ? { delaySeconds } : undefined,
  );
}
