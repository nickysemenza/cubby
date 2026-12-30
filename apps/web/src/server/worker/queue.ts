import {
  r2EventNotificationSchema,
  type R2EventNotification,
} from "@cubby/schemas/queue-messages";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import * as Sentry from "@sentry/cloudflare";

import { quietHoursEnd } from "~/lib/household-date";
import { withCfEnv } from "~/server/cf-env";
import {
  RETRY_EXHAUSTED_TAG,
  reportsWhenExhausted,
  unreportedReason,
} from "~/server/errors/unreported-error";
import {
  memoryCheckpoint,
  withWorkerInvocation,
} from "~/server/observability/isolate-activity";
import { createLogger, withLogContext } from "~/server/observability/log";
import { QUEUE_NAMES } from "~/server/worker-identity";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  backgroundJobLabel,
  backgroundJobMessageSchema,
  type BackgroundJobMessage,
} from "~/server/worker/background-jobs";
import type { BackgroundQueueBatch } from "~/server/workflows/background-queue-types";

import backgroundQueueConsumer from "./background-queue-consumer.json";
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
import { resolveWorkerName } from "./worker-name";

const queueLog = createLogger("queue");
// Cloudflare delivers attempt 1 plus `maxRetries` retries before moving a
// message to `cubby-background-dlq`.
const MAX_BACKGROUND_DELIVERY_ATTEMPTS = backgroundQueueConsumer.maxRetries + 1;
const SAFE_KIND_PATTERN = /^[a-z0-9_.:-]{1,64}$/i;
const SAFE_ACTION_PATTERN = /^[A-Za-z]{1,40}$/;

interface QueueEnvelopeMetadata {
  bodyType:
    | "null"
    | "array"
    | "object"
    | "string"
    | "number"
    | "boolean"
    | "bigint"
    | "symbol"
    | "undefined"
    | "function";
  version?: number;
  kind?: string;
  action?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extract non-PII envelope metadata for logging and DLQ Sentry alerts. */
function extractQueueMessageMetadata(body: unknown): QueueEnvelopeMetadata {
  if (body === null) return { bodyType: "null" };
  if (Array.isArray(body)) return { bodyType: "array" };
  if (typeof body !== "object") return { bodyType: typeof body };
  const record = body as Record<string, unknown>;
  const version =
    typeof record.version === "number" && Number.isFinite(record.version)
      ? record.version
      : undefined;
  const kind =
    typeof record.kind === "string" && SAFE_KIND_PATTERN.test(record.kind)
      ? record.kind
      : undefined;
  const action =
    typeof record.action === "string" && SAFE_ACTION_PATTERN.test(record.action)
      ? record.action
      : undefined;
  return {
    bodyType: "object",
    ...(version !== undefined ? { version } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(action !== undefined ? { action } : {}),
  };
}

/** Retired legacy envelopes (e.g. v1/v2/v3 kernel permits) are safely dropped. */
function isRetiredLegacyMessage(body: unknown): boolean {
  if (!isRecord(body)) return false;
  return (
    typeof body.version === "number" &&
    Number.isInteger(body.version) &&
    body.version >= 1 &&
    body.version < BACKGROUND_JOB_MESSAGE_VERSION
  );
}

function unparseableRetryDelaySeconds(attempts: number | undefined): number {
  const attempt = Math.max(1, attempts ?? 1);
  return Math.min(300, 30 * 2 ** (attempt - 1));
}

function handleBackgroundDlqBatch(batch: QueueDelivery): void {
  for (const message of batch.messages) {
    const metadata = extractQueueMessageMetadata(message.body);
    const details = {
      queue: batch.queue,
      ...metadata,
      ...(message.id !== undefined ? { messageId: message.id } : {}),
      ...(message.attempts !== undefined ? { attempts: message.attempts } : {}),
    };
    queueLog.error("background_queue_dead_lettered", details);
    Sentry.captureMessage("Background queue message dead-lettered", {
      level: "error",
      tags: {
        queue: batch.queue,
        ...(metadata.kind !== undefined ? { job_kind: metadata.kind } : {}),
        ...(metadata.version !== undefined
          ? { message_version: String(metadata.version) }
          : {}),
      },
      extra: details,
    });
    message.ack();
  }
}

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

/**
 * Partition R2 Event Notifications, v4 direct jobs, retired legacy messages,
 * and unparseable current/future messages (which must retry rather than drop
 * during deploy skew).
 */
function partitionBackgroundMessages(
  messages: BackgroundQueueBatch["messages"],
): {
  r2Events: Array<{
    event: R2EventNotification;
    message: BackgroundQueueBatch["messages"][number];
  }>;
  v4Jobs: Array<{
    job: BackgroundJobMessage;
    message: BackgroundQueueBatch["messages"][number];
  }>;
  retired: BackgroundQueueBatch["messages"];
  unparseable: Array<{
    message: BackgroundQueueBatch["messages"][number];
    issueCodes: string[];
  }>;
} {
  const r2Events: Array<{
    event: R2EventNotification;
    message: BackgroundQueueBatch["messages"][number];
  }> = [];
  const v4Jobs: Array<{
    job: BackgroundJobMessage;
    message: BackgroundQueueBatch["messages"][number];
  }> = [];
  const retired: BackgroundQueueBatch["messages"][number][] = [];
  const unparseable: Array<{
    message: BackgroundQueueBatch["messages"][number];
    issueCodes: string[];
  }> = [];
  for (const message of messages) {
    const r2 = r2EventNotificationSchema.safeParse(message.body);
    if (r2.success) {
      r2Events.push({ event: r2.data, message });
      continue;
    }
    const v4 = backgroundJobMessageSchema.safeParse(message.body);
    if (v4.success) {
      v4Jobs.push({ job: v4.data, message });
      continue;
    }
    if (isRetiredLegacyMessage(message.body)) {
      retired.push(message);
      continue;
    }
    unparseable.push({
      message,
      issueCodes: [...new Set(v4.error.issues.map((issue) => issue.code))],
    });
  }
  return { r2Events, v4Jobs, retired, unparseable };
}

// Routine scheduled/bulk sweeps held back during quiet hours. Write-triggered
// lanes (`derived_drain`, `derived_target_sweep`, `derived_catch_up`)
// intentionally stay outside this set: the write already woke Neon, a pending
// sweep keeps its values reading stale until it runs, and `derived_catch_up`
// is the only drain for stale `MealRecipe.decisionTotals` and newly written
// search documents.
const QUIET_HOURS_ROUTINE_V4_KINDS = new Set<BackgroundJobMessage["kind"]>([
  "scheduled_job",
  "derived_snapshot",
  "embedding_sync",
  "photo_embedding_sync",
  "product_cover_lookup",
  // Field fills and record analyses are write-triggered. Acknowledging them
  // here would discard member edits and retries waiting for included usage.
  // A daytime poll; the account object re-arms it for the morning.
  "parcel_burst_sync",
]);

/** Routine work quiet hours hold back; a member's Run now still runs. */
function quietHoursRoutine(job: BackgroundJobMessage): boolean {
  if (job.kind === "scheduled_job" && job.manual) return false;
  if (job.kind === "derived_snapshot" && job.reason === "manual") return false;
  return QUIET_HOURS_ROUTINE_V4_KINDS.has(job.kind);
}

/**
 * Routine work quiet hours acknowledge unread. Purchase discovery asks
 * CronGate first (`handleZeroDbBackgroundJob`), because a member may have
 * joined the walk after its next step was sent.
 */
function quietHoursDrop(job: BackgroundJobMessage): boolean {
  return (
    quietHoursRoutine(job) &&
    !(job.kind === "scheduled_job" && job.jobKey === "purchase-discovery")
  );
}

function v4JobPriority(job: BackgroundJobMessage): number {
  switch (job.kind) {
    case "run_step":
      return 0;
    case "field_fill":
    case "record_analysis":
    case "image_metadata":
    case "cloud_image_jobs":
    case "location_inventory":
      return 1;
    case "derived_catch_up":
      return 2;
    default:
      return 3;
  }
}

function isFreshSweepKickoff(job: BackgroundJobMessage): string | null {
  if (
    (job.kind === "derived_conversions" ||
      job.kind === "derived_quality" ||
      job.kind === "derived_snapshot" ||
      job.kind === "embedding_sync" ||
      job.kind === "photo_embedding_sync") &&
    job.cursor == null
  ) {
    return job.kind;
  }
  if (
    job.kind === "derived_catch_up" &&
    job.cursor == null &&
    !job.entity &&
    !job.recordId
  ) {
    return job.kind;
  }
  if (job.kind === "derived_target_sweep" && job.cursor == null)
    return `${job.kind}:${job.target}`;
  // One drain per batch: a drain rechecks for captured writes when it ends.
  if (job.kind === "derived_drain") return job.kind;
  if (job.kind === "cloud_image_jobs") return job.kind;
  // `purchase-discovery` is left to CronGate, which knows each message by its
  // ID: here a replay of a finished wake would stand in for a new one.
  if (
    job.kind === "scheduled_job" &&
    job.jobKey === "retention" &&
    job.cursor == null &&
    !job.manual
  )
    return job.jobKey;
  return null;
}

async function staleRoutineBatch(batch: QueueDelivery): Promise<boolean> {
  if (batch.queue !== QUEUE_NAMES.background || !batch.messages.length)
    return false;
  const { r2Events, v4Jobs, unparseable } = partitionBackgroundMessages(
    batch.messages,
  );
  if (r2Events.length > 0 || unparseable.length > 0) return false;
  if (v4Jobs.length === 0) return true;
  if (!quietHoursEnd()) return false;
  return v4Jobs.every((entry) => quietHoursDrop(entry.job));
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
  const workload = placed ? "queue.placed" : "queue";
  const workerName = resolveWorkerName(env);
  Sentry.setTags({
    worker: workerName,
    workload,
    queue: batch.queue,
    ...(forwardId ? { forward_id: forwardId } : {}),
  });
  return withLogContext(
    {
      worker: workerName,
      workload,
      queue: batch.queue,
      messageCount: batch.messages.length,
      ...(forwardId ? { forwardId } : {}),
    },
    () =>
      withCfEnv(env, () =>
        withWorkerInvocation(
          "cf.queue",
          async () => {
            if (batch.queue === QUEUE_NAMES.background)
              memoryCheckpoint("worker.queue.start", {
                batchMessages: batch.messages.length,
              });
            if (batch.queue === QUEUE_NAMES.backgroundDlq) {
              handleBackgroundDlqBatch(batch);
              return;
            }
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
                : { r2Events: [], v4Jobs: [], retired: [], unparseable: [] };
            for (const retired of partitioned.retired) retired.ack();
            for (const entry of partitioned.unparseable) {
              const metadata = extractQueueMessageMetadata(entry.message.body);
              const delaySeconds = unparseableRetryDelaySeconds(
                entry.message.attempts,
              );
              queueLog.warn("background_queue_unparseable_message_retry", {
                queue: batch.queue,
                ...metadata,
                delaySeconds,
                ...(entry.message.id !== undefined
                  ? { messageId: entry.message.id }
                  : {}),
                ...(entry.message.attempts !== undefined
                  ? { attempts: entry.message.attempts }
                  : {}),
                issueCodes: entry.issueCodes,
              });
              entry.message.retry({ delaySeconds });
            }
            const dbV4Jobs: typeof partitioned.v4Jobs = [];
            if (partitioned.v4Jobs.length > 0) {
              const { handleZeroDbBackgroundJob } =
                await import("~/server/workflows/background-tasks/dispatch-v4");
              const quietEnd = quietHoursEnd();
              const freshSweepIndexes = new Map<string, number>();
              for (const entry of partitioned.v4Jobs) {
                if (quietEnd && quietHoursDrop(entry.job)) {
                  entry.message.ack();
                  continue;
                }
                if (
                  quietEnd &&
                  entry.job.kind === "run_step" &&
                  entry.job.routine === true
                ) {
                  const delaySeconds = Math.min(
                    43_200,
                    Math.max(
                      60,
                      Math.ceil((quietEnd.getTime() - Date.now()) / 1_000),
                    ),
                  );
                  entry.message.retry({ delaySeconds });
                  continue;
                }
                if (
                  await handleZeroDbBackgroundJob(entry.job, entry.message.id)
                ) {
                  entry.message.ack();
                  continue;
                }
                const sweepKey = isFreshSweepKickoff(entry.job);
                if (sweepKey) {
                  const index = freshSweepIndexes.get(sweepKey);
                  if (index !== undefined) {
                    const retained = dbV4Jobs[index]!;
                    // The retry can owe follow-up work even if the fresh sweep finds nothing.
                    if (
                      (entry.message.attempts ?? 1) >
                      (retained.message.attempts ?? 1)
                    ) {
                      retained.message.ack();
                      dbV4Jobs[index] = entry;
                    } else {
                      entry.message.ack();
                    }
                    continue;
                  }
                  freshSweepIndexes.set(sweepKey, dbV4Jobs.length);
                }
                dbV4Jobs.push(entry);
              }
              dbV4Jobs.sort(
                (left, right) =>
                  v4JobPriority(left.job) - v4JobPriority(right.job),
              );
            }
            if (
              batch.queue === QUEUE_NAMES.background &&
              !partitioned.r2Events.length &&
              !dbV4Jobs.length
            )
              return;

            // One shared two-socket pool per invocation, closed when it finishes
            // (docs/infrastructure.md#background-connection-budget).
            await withInvocationDbOperationMetric(
              env,
              {
                route: `queue:${batch.queue}`,
                workload: placed ? "queue.placed" : "queue",
                routine:
                  dbV4Jobs.length > 0 &&
                  !partitioned.r2Events.length &&
                  dbV4Jobs.every((entry) => quietHoursRoutine(entry.job)),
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
                        await import("~/domains/image/server/service/r2-event-handler");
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

                    if (dbV4Jobs.length > 0) {
                      const [
                        { executeBackgroundJobV4 },
                        { recordDatabaseWrite },
                      ] = await Promise.all([
                        import("~/server/workflows/background-tasks/dispatch-v4"),
                        import("~/server/db/freshness/client"),
                      ]);
                      let anySucceeded = false;
                      for (const entry of dbV4Jobs) {
                        await withLogContext(
                          {
                            jobKind: entry.job.kind,
                            ...(entry.message.id
                              ? { messageId: entry.message.id }
                              : {}),
                            ...(entry.message.attempts !== undefined
                              ? { attempts: entry.message.attempts }
                              : {}),
                          },
                          async () => {
                            try {
                              const deferral =
                                await withInvocationDbOperationMetric(
                                  env,
                                  {
                                    route: backgroundJobLabel(entry.job),
                                    workload,
                                  },
                                  () =>
                                    executeBackgroundJobV4(
                                      db,
                                      entry.job,
                                      entry.message.id,
                                      entry.message.attempts,
                                    ),
                                  "db_job",
                                );
                              if (deferral) {
                                entry.message.retry({
                                  delaySeconds: deferral.retryInSeconds,
                                });
                                return;
                              }
                              entry.message.ack();
                              anySucceeded = true;
                            } catch (error) {
                              const unreported = unreportedReason(error);
                              const exhausted =
                                entry.message.attempts !== undefined &&
                                entry.message.attempts >=
                                  MAX_BACKGROUND_DELIVERY_ATTEMPTS;
                              if (
                                unreported &&
                                !(exhausted && reportsWhenExhausted(unreported))
                              ) {
                                queueLog.warn(
                                  "v4 background job deferred or retryable",
                                  {
                                    kind: entry.job.kind,
                                    reason: unreported,
                                    error: getErrorMessage(error),
                                  },
                                );
                                Sentry.captureException(error, {
                                  tags: { job_kind: entry.job.kind },
                                });
                              } else {
                                queueLog.error(
                                  unreported
                                    ? "v4 background job failed after retries"
                                    : "v4 background job failed",
                                  {
                                    kind: entry.job.kind,
                                    ...(unreported
                                      ? { reason: unreported }
                                      : {}),
                                    error,
                                  },
                                );
                                Sentry.captureException(error, {
                                  tags: {
                                    job_kind: entry.job.kind,
                                    ...(unreported
                                      ? { [RETRY_EXHAUSTED_TAG]: "true" }
                                      : {}),
                                  },
                                });
                              }
                              entry.message.retry({ delaySeconds: 60 });
                            }
                          },
                        );
                      }
                      if (anySucceeded) {
                        await recordDatabaseWrite("kernel");
                      }
                    }
                  },
                );
              },
            );
          },
          {
            "cubby.worker": workerName,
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
      ),
  );
}
