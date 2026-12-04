import {
  backgroundTaskMessageSchema,
  r2EventNotificationSchema,
  type R2EventNotification,
} from "@cubby/schemas/queue-messages";
import * as Sentry from "@sentry/cloudflare";
import { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import { TELEMETRY_SCHEMA_VERSION } from "~/lib/http-cache";
import { getSourceRelease, withCfEnv } from "~/server/cf-env";
import { db, withInvocationDb } from "~/server/db";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { recordDatabaseWrite } from "~/server/db/freshness/client";
import { recordDbOperationMetric } from "~/server/observability/analytics-engine";
import { withInvocationTrace } from "~/server/observability/tracing";
import { QUEUE_NAMES } from "~/server/worker-identity";
import type { BackgroundQueueBatch } from "~/server/workflows/background-queue-types";

import { forwardToPlaced } from "./placed";

type QueueDelivery = Omit<BackgroundQueueBatch, "queue"> & {
  readonly queue: string;
};

const outcomesSchema = z.array(
  z.discriminatedUnion("action", [
    z.object({ action: z.literal("ack") }),
    z.object({
      action: z.literal("retry"),
      delaySeconds: z.number().optional(),
    }),
  ]),
);

// The placed callee settles each message; the caller applies the outcomes.
async function forwardBackgroundQueue(batch: QueueDelivery, env: Env) {
  const response = await forwardToPlaced(env, {
    event: "queue",
    queue: batch.queue,
    bodies: batch.messages.map((message) => message.body),
  });
  if (!response) return false;
  const outcomes = outcomesSchema.parse(await response.json());
  if (outcomes.length !== batch.messages.length)
    throw new Error("Background forwarding returned an invalid outcome count");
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
  bodies: readonly unknown[],
  env: Env,
  forwardId?: string,
) {
  const outcomes: z.infer<typeof outcomesSchema> = [];
  const messages = bodies.map((body, index) => ({
    body,
    ack: () => {
      outcomes[index] ??= { action: "ack" };
    },
    retry: (options?: { delaySeconds: number }) => {
      outcomes[index] ??= {
        action: "retry",
        delaySeconds: options?.delaySeconds,
      };
    },
  }));
  await runQueueInvocation({ queue, messages }, env, true, forwardId);
  // A delivery that returns without settling a message acknowledges it.
  return Response.json(
    bodies.map((_, index) => outcomes[index] ?? { action: "ack" }),
  );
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
        body.recoveryBatch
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
        const queueStartedAt = performance.now();
        let queueStatus: "ok" | "error" = "ok";
        await withDatabaseOperationMetrics(async (dbMetrics) => {
          try {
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
                  if (wrote) await recordDatabaseWrite("kernel");
                }

                if (activePermits.length === 0) return;

                // Defer domain consumer evaluation until this transport is selected.
                const { handleBackgroundQueueBatch } =
                  await import("~/server/workflows/background-tasks/consume");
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
          } catch (error) {
            queueStatus = "error";
            throw error;
          } finally {
            if (
              dbMetrics.queryCount > 0 ||
              dbMetrics.acquireCount > 0 ||
              queueStatus === "error"
            ) {
              recordDbOperationMetric(
                {
                  route: `queue:${batch.queue}`,
                  workload: placed ? "queue.placed" : "queue",
                  status: queueStatus,
                  release: getSourceRelease(env).commit,
                  durationMs: Math.max(
                    0,
                    Math.round(performance.now() - queueStartedAt),
                  ),
                  metrics: dbMetrics,
                },
                env.TELEMETRY,
              );
            }
          }
        });
      },
      {
        "cubby.workload": placed ? "queue.placed" : "queue",
        ...(forwardId ? { "cubby.forward.id": forwardId } : {}),
        "messaging.destination.name": batch.queue,
        "messaging.batch.message_count": batch.messages.length,
        "service.version": env.CF_VERSION_METADATA.id,
        "cubby.telemetry.schema_version": TELEMETRY_SCHEMA_VERSION,
      },
    ),
  );
}
