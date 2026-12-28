import { QUEUE_NAMES } from "~/server/worker-identity";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  DIRECT_RUN_STEP_REASON,
  enqueueBackgroundJob,
  type HostedRunStepPurpose,
} from "~/server/worker/background-jobs";
import { forwardToPlaced } from "~/server/worker/placed";

/** The queue remains the backup. The Run's lease keeps the two steps apart. */
export function forwardMemberRunStep(
  env: Env,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  runId: string,
  purpose: HostedRunStepPurpose,
): void {
  ctx.waitUntil(
    forwardToPlaced(env, {
      event: "queue",
      queue: QUEUE_NAMES.background,
      messages: [
        {
          body: {
            version: BACKGROUND_JOB_MESSAGE_VERSION,
            kind: "run_step",
            runId,
            purpose,
            reason: DIRECT_RUN_STEP_REASON,
          },
        },
      ],
    }).catch(() => undefined), // SILENT: forwardToPlaced reports its failure.
  );
}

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
