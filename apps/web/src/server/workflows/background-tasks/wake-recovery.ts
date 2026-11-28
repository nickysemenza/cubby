import { retryWithBackoff } from "@cubby/shared/retry";
import { createLogger } from "@cubby/worker-tracing";

import { getDatabaseFreshnessNamespace } from "~/server/cf-env";

const log = createLogger("wake-recovery");
const ARM_RETRY_DELAYS_MS = [250, 1_000];

/**
 * Urgent lost-wake recovery hooks for immediate kernel permits. The
 * transport calls `armWakeRecovery` before sending each immediate permit and
 * carries a returned token in `body.recovery`; the consumer calls
 * `ackWakeRecovery` with a batch's tokens once its work and wake offers
 * succeed. Routine permits never carry a token; ring permits do.
 */
export async function armWakeRecovery(input: {
  source: string;
  at: Date | null;
  /** A device ring permit; its recovery must ring as well as wake. */
  ring?: true;
}): Promise<string | undefined> {
  const namespace = getDatabaseFreshnessNamespace();
  if (!namespace) return undefined;
  // Repeating an RPC after a lost response retains the same recovery record.
  const token = crypto.randomUUID();
  try {
    await retryWithBackoff(
      () =>
        namespace
          .getByName("household", { locationHint: "wnam" })
          .armWakeRecovery({
            token,
            at: input.at?.toISOString() ?? null,
            ...(input.ring ? { ring: input.ring } : {}),
          }),
      {
        delayFor: (outcome, attempt) =>
          outcome.ok ? null : (ARM_RETRY_DELAYS_MS[attempt] ?? null),
      },
    );
    return token;
  } catch (error) {
    // Sending the original permit can still succeed when the recovery owner is unavailable.
    log.error("urgent wake recovery unavailable", {
      source: input.source,
      error,
    });
    return undefined;
  }
}

export async function ackWakeRecovery(
  tokens: readonly string[],
): Promise<void> {
  if (!tokens.length) return;
  const namespace = getDatabaseFreshnessNamespace();
  if (!namespace) return;
  // A failed acknowledgement leaves the alarm's recovery live for another delivery.
  await namespace
    .getByName("household", { locationHint: "wnam" })
    .ackWakeRecovery([...new Set(tokens)]);
}
