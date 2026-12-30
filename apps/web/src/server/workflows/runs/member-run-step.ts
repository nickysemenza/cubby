import { createLogger } from "~/server/observability/log";
import { withStoreSecrets } from "~/server/store-secrets";
import { QUEUE_NAMES } from "~/server/worker-identity";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  DIRECT_RUN_STEP_REASON,
  type HostedRunStepPurpose,
} from "~/server/worker/background-jobs";
import { forwardToPlaced } from "~/server/worker/placed";

const log = createLogger("member-run-step");

/** The queue remains the backup. The Run's lease keeps the two steps apart. */
export function forwardMemberRunStep(
  env: Env,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  runId: string,
  purpose: HostedRunStepPurpose,
): void {
  ctx.waitUntil(
    forward(env, runId, purpose).catch((error) =>
      log.warn("member run step not forwarded", { runId, error }),
    ),
  );
}

async function forward(env: Env, runId: string, purpose: HostedRunStepPurpose) {
  // Durable Objects pass their raw environment, without its store secrets.
  await forwardToPlaced(await withStoreSecrets(env), {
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
  });
}
