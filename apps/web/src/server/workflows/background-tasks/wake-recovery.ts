import { backgroundTaskMessageSchema } from "@cubby/schemas/queue-messages";
import { retryWithBackoff } from "@cubby/shared/retry";
import { createLogger } from "@cubby/worker-tracing";

import { getDatabaseFreshnessNamespace } from "~/server/cf-env";
import type { DatabaseFreshnessRpc } from "~/server/db/freshness/rpc";

import type { BackgroundQueueBatch } from "../background-queue-types";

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
            admitted: true,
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

const household = () => {
  const namespace = getDatabaseFreshnessNamespace();
  if (!namespace) throw new Error("DB_FRESHNESS is not bound");
  return namespace.getByName("household", { locationHint: "wnam" });
};

/** Offer the single pending future wake; a winning `arm` also retains its recovery. */
export async function offerKernelWake(
  input: Parameters<DatabaseFreshnessRpc["offerKernelWake"]>[0],
): Promise<string | null> {
  const stub = household();
  // A retry after a lost response carries the same token, so a win stays a win.
  return retryWithBackoff(() => stub.offerKernelWake(input), {
    delayFor: (outcome, attempt) =>
      outcome.ok ? null : (ARM_RETRY_DELAYS_MS[attempt] ?? null),
  });
}

export async function clearKernelWake(
  delivered: readonly string[],
): Promise<void> {
  if (delivered.length) await household().clearKernelWake(delivered);
}

/**
 * Settle acknowledged copies and fence batched replay before PG. Keep the
 * full wire intent on storage/RPC failure so urgent delivery still works.
 */
export async function admitRecoveryMessages(
  messages: BackgroundQueueBatch["messages"],
): Promise<BackgroundQueueBatch["messages"]> {
  const namespace = getDatabaseFreshnessNamespace();
  if (!namespace) return messages;
  const admitted = await Promise.all(
    messages.map(async (message) => {
      const body = backgroundTaskMessageSchema.safeParse(message.body).data;
      if (!body) return message;
      if (!body.recoveryBatch && !body.recovery) return message;
      try {
        const stub = namespace.getByName("household", { locationHint: "wnam" });
        if (body.recoveryBatch) {
          const { id, wakes } = body.recoveryBatch;
          const claimed = new Set(
            await stub.claimWakeRecoveryBatch(
              id,
              wakes.map((wake) => wake.token),
            ),
          );
          const pending = wakes.filter((wake) => claimed.delete(wake.token));
          if (pending.length)
            return {
              body: { ...body, recoveryBatch: { id, wakes: pending } },
              ack: () => message.ack(),
              retry: (options?: { delaySeconds: number }) =>
                message.retry(options),
              ...(message.attempts === undefined
                ? {}
                : { attempts: message.attempts }),
            };
        } else if (
          body.recovery &&
          (await stub.hasPendingWakeRecovery(body.recovery))
        ) {
          return message;
        }
        message.ack();
        return null;
      } catch (error) {
        log.error("urgent replay admission unavailable", { error });
        return message;
      }
    }),
  );
  return admitted.filter((message) => message !== null);
}

export async function ackWakeRecovery(
  tokens: readonly string[],
  batchId?: string,
): Promise<void> {
  if (!tokens.length) return;
  const namespace = getDatabaseFreshnessNamespace();
  if (!namespace) return;
  // A failed acknowledgement leaves the alarm's recovery live for another delivery.
  const stub = namespace.getByName("household", { locationHint: "wnam" });
  const unique = [...new Set(tokens)];
  if (batchId) await stub.ackWakeRecovery(unique, batchId);
  else await stub.ackWakeRecovery(unique);
}
