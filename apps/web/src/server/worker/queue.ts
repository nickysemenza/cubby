import {
  backgroundTaskMessageSchema,
  r2EventNotificationSchema,
  type R2EventNotification,
} from "@cubby/schemas/queue-messages";
import * as Sentry from "@sentry/cloudflare";

import { quietHoursEnd } from "~/lib/household-date";
import { withCfEnv } from "~/server/cf-env";
import { withInvocationTrace } from "~/server/observability/tracing";
import { QUEUE_NAMES } from "~/server/worker-identity";
import type { BackgroundQueueBatch } from "~/server/workflows/background-queue-types";

import { withInvocationDbOperationMetric } from "./db-operation-metric";
import {
  captureForwardUnknownOutcome,
  FORWARD_ID_HEADER,
  forwardToPlaced,
  placedQueueReceiptSchema,
  type PlacedEvent,
  type PlacedQueueMessage,
  type PlacedQueueOutcome,
} from "./placed";
import { TELEMETRY_SCHEMA_VERSION } from "./response-headers";

type QueueDelivery = Omit<BackgroundQueueBatch, "queue"> & {
  readonly queue: string;
};

// The placed callee settles each message and returns a correlated receipt; the
// caller verifies correlation before applying outcomes and never resends inline.
async function forwardBackgroundQueue(batch: QueueDelivery, env: Env) {
  const event: Extract<PlacedEvent, { event: "queue" }> = {
    event: "queue",
    queue: batch.queue,
    messages: batch.messages.map((message) => ({
      ...(message.id !== undefined ? { id: message.id } : {}),
      ...(message.attempts !== undefined ? { attempts: message.attempts } : {}),
      body: message.body,
    })),
  };
  const forwarded = await forwardToPlaced(env, event);
  if (!forwarded) return false;
  const { response, forwardId, startedAt } = forwarded;
  let outcomes: PlacedQueueOutcome[];
  try {
    const echoedForwardId = response.headers.get(FORWARD_ID_HEADER);
    if (echoedForwardId !== null && echoedForwardId !== forwardId) {
      throw new Error(
        "Background forwarding returned a mismatched correlation header",
      );
    }
    const receipt = placedQueueReceiptSchema.parse(await response.json());
    if (receipt.forwardId !== null && receipt.forwardId !== forwardId) {
      throw new Error(
        "Background forwarding returned a mismatched receipt forwardId",
      );
    }
    if (receipt.outcomes.length !== batch.messages.length) {
      throw new Error(
        "Background forwarding returned an invalid outcome count",
      );
    }
    for (let index = 0; index < receipt.outcomes.length; index++) {
      const outcome = receipt.outcomes[index]!;
      const expectedId = batch.messages[index]!.id;
      if (
        expectedId !== undefined &&
        outcome.id !== undefined &&
        outcome.id !== expectedId
      ) {
        throw new Error(
          "Background forwarding returned a mismatched message receipt id",
        );
      }
    }
    outcomes = receipt.outcomes;
  } catch (error) {
    captureForwardUnknownOutcome(error, {
      event,
      forwardId,
      phase: "receipt",
      startedAt,
      response,
    });
    throw error;
  }
  outcomes.forEach((outcome, index) => {
    const message = batch.messages[index]!;
    if (outcome.action === "ack") message.ack();
    else
      message.retry(
        outcome.delaySeconds === undefined
          ? undefined
          : { delaySeconds: outcome.delaySeconds },
      );
  });
  return true;
}

/** The placed side of {@link forwardBackgroundQueue}. */
export async function runPlacedQueue(
  queue: string,
  forwardedMessages: readonly PlacedQueueMessage[],
  env: Env,
  forwardId?: string,
) {
  const outcomes: (PlacedQueueOutcome | undefined)[] = [];
  const messages = forwardedMessages.map((entry, index) => ({
    ...(entry.id !== undefined ? { id: entry.id } : {}),
    ...(entry.attempts !== undefined ? { attempts: entry.attempts } : {}),
    body: entry.body,
    ack: () => {
      outcomes[index] ??= {
        action: "ack",
        ...(entry.id !== undefined ? { id: entry.id } : {}),
        settled: "explicit",
      };
    },
    retry: (options?: { delaySeconds: number }) => {
      outcomes[index] ??= {
        action: "retry",
        ...(entry.id !== undefined ? { id: entry.id } : {}),
        delaySeconds: options?.delaySeconds,
        settled: "explicit",
      };
    },
  }));
  await runQueueInvocation({ queue, messages }, env, true, forwardId);
  // A delivery that returns without settling a message acknowledges it implicitly.
  const settledOutcomes: PlacedQueueOutcome[] = forwardedMessages.map(
    (entry, index) =>
      outcomes[index] ?? {
        action: "ack",
        ...(entry.id !== undefined ? { id: entry.id } : {}),
        settled: "implicit",
      },
  );
  return Response.json({
    forwardId: forwardId ?? null,
    outcomes: settledOutcomes,
  });
}

/** Partition R2 Event Notifications from background kernel permits. */
function partitionBackgroundMessages(
  messages: BackgroundQueueBatch["messages"],
): {
  r2Events: Array<{
    event: R2EventNotification;
    message: BackgroundQueueBatch["messages"][number];
  }>;
  permits: BackgroundQueueBatch["messages"];
} {
  const r2Events: Array<{
    event: R2EventNotification;
    message: BackgroundQueueBatch["messages"][number];
  }> = [];
  const permits: BackgroundQueueBatch["messages"][number][] = [];
  for (const message of messages) {
    const r2 = r2EventNotificationSchema.safeParse(message.body);
    if (r2.success) {
      r2Events.push({ event: r2.data, message });
    } else {
      permits.push(message);
    }
  }
  return { r2Events, permits };
}

/** A late automatic permit can be acknowledged before opening Postgres. */
function isStaleRoutinePermits(
  messages: BackgroundQueueBatch["messages"],
): boolean {
  if (!messages.length || !quietHoursEnd()) return false;
  return messages.every((message) => {
    const body = backgroundTaskMessageSchema.safeParse(message.body).data;
    return (
      !body ||
      body.routine === true ||
      !(
        body.admitted ||
        body.ring ||
        body.emptyTurns ||
        body.recovery ||
        body.recoveryBatch ||
        body.dispatchPasses ||
        body.drainScopes
      )
    );
  });
}

async function staleRoutineBatch(batch: QueueDelivery): Promise<boolean> {
  if (batch.queue !== QUEUE_NAMES.background || !batch.messages.length)
    return false;
  const { r2Events, permits } = partitionBackgroundMessages(batch.messages);
  if (r2Events.length > 0) return false;
  return isStaleRoutinePermits(permits);
}

// A background batch wakes the bounded kernel runner; the kernel rows own
// its retries, including when a permit envelope is unreadable.
export async function handleQueueInvocation(
  batch: QueueDelivery,
  env: Env,
  _ctx: { waitUntil(promise: Promise<unknown>): void },
) {
  return runQueueInvocation(batch, env, false);
}

async function runQueueInvocation(
  batch: QueueDelivery,
  env: Env,
  placed: boolean,
  forwardId?: string,
) {
  return withCfEnv(env, () =>
    withInvocationTrace(
      "cf.queue",
      async () => {
        if (
          batch.queue !== QUEUE_NAMES.telemetry &&
          batch.queue !== QUEUE_NAMES.background
        )
          throw new Error(`Unexpected queue: ${batch.queue}`);
        if (await staleRoutineBatch(batch)) {
          for (const message of batch.messages) message.ack();
          return;
        }
        if (
          !placed &&
          batch.queue === QUEUE_NAMES.background &&
          (await forwardBackgroundQueue(batch, env))
        )
          return;

        const partitioned =
          batch.queue === QUEUE_NAMES.background
            ? partitionBackgroundMessages(batch.messages)
            : { r2Events: [], permits: batch.messages };
        const admittedPermits =
          batch.queue === QUEUE_NAMES.background &&
          partitioned.permits.length > 0
            ? await (
                await import("~/server/workflows/background-tasks/wake-recovery")
              ).admitRecoveryMessages(partitioned.permits)
            : partitioned.permits;
        const activePermits: BackgroundQueueBatch["messages"] =
          batch.queue === QUEUE_NAMES.background &&
          isStaleRoutinePermits(admittedPermits)
            ? (() => {
                for (const message of admittedPermits) message.ack();
                return [];
              })()
            : admittedPermits;
        if (!partitioned.r2Events.length && !activePermits.length) return;

        // One shared two-socket pool per invocation, closed when it finishes
        // (docs/infrastructure.md#background-connection-budget).
        await withInvocationDbOperationMetric(
          env,
          {
            route: `queue:${batch.queue}`,
            workload: placed ? "queue.placed" : "queue",
            routine:
              activePermits.length > 0 &&
              !partitioned.r2Events.length &&
              activePermits.every(
                (message) =>
                  backgroundTaskMessageSchema.safeParse(message.body).data
                    ?.routine === true,
              ),
          },
          async () => {
            const { db, withInvocationDb } = await import("~/server/db");
            await withInvocationDb(
              env.HYPERDRIVE_BACKGROUND.connectionString,
              async () => {
                if (batch.queue === QUEUE_NAMES.telemetry) {
                  const { processTelemetryQueueBatch } =
                    await import("~/server/observability/telemetry-queue");
                  await processTelemetryQueueBatch(db, {
                    ...batch,
                    queue: QUEUE_NAMES.telemetry,
                  });
                  return;
                }

                if (partitioned.r2Events.length > 0) {
                  const { handleR2EventNotifications } =
                    await import("~/server/domains/image/service/r2-event-handler");
                  const wrote = await handleR2EventNotifications(
                    db,
                    partitioned.r2Events,
                    {
                      bucketName: env.R2_BUCKET_NAME,
                      keyPrefix: env.R2_KEY_PREFIX,
                      captureException: (error) => {
                        Sentry.captureException(error);
                      },
                    },
                  );
                  if (wrote) {
                    const { recordDatabaseWrite } =
                      await import("~/server/db/freshness/client");
                    await recordDatabaseWrite("kernel");
                  }
                }

                if (activePermits.length === 0) return;

                // Defer domain consumer evaluation until this transport is selected.
                const [
                  { handleBackgroundQueueBatch },
                  { recordDatabaseWrite },
                ] = await Promise.all([
                  import("~/server/workflows/background-tasks/consume"),
                  import("~/server/db/freshness/client"),
                ]);
                await handleBackgroundQueueBatch(
                  db,
                  {
                    ...batch,
                    queue: QUEUE_NAMES.background,
                    messages: activePermits,
                  },
                  {
                    captureException: (error) => {
                      Sentry.captureException(error);
                    },
                    afterSuccess: async () => {
                      await recordDatabaseWrite("kernel");
                    },
                  },
                );
              },
            );
          },
        );
      },
      {
        "cubby.workload": placed ? "queue.placed" : "queue",
        ...(forwardId ? { "cubby.forward.id": forwardId } : {}),
        "messaging.destination.name": batch.queue,
        "messaging.batch.message_count": batch.messages.length,
        ...(batch.messages.some((message) => message.id)
          ? {
              "messaging.batch.message_ids": batch.messages
                .flatMap((message) => (message.id ? [message.id] : []))
                .slice(0, 50)
                .join(","),
            }
          : {}),
        "service.version": env.CF_VERSION_METADATA.id,
        "cubby.telemetry.schema_version": TELEMETRY_SCHEMA_VERSION,
      },
    ),
  );
}
