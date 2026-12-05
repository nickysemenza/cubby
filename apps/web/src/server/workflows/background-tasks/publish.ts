import { AsyncLocalStorage } from "node:async_hooks";

import {
  backgroundTaskSchema,
  type BackgroundTaskInput,
  type BackgroundTaskReceipt,
} from "@cubby/schemas/background-tasks";
import { BACKGROUND_TASK_MESSAGE_VERSION } from "@cubby/schemas/queue-messages";
import { retryWithBackoff } from "@cubby/shared/retry";
import { createLogger } from "@cubby/worker-tracing";

import { quietHoursEnd } from "~/lib/household-date";
import { afterResponse, getBackgroundQueue } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { runAfterCommit } from "~/server/db/helpers/core";
import {
  repositoryAfterCommit,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { recordWakeMetric } from "~/server/observability/analytics-engine";

import type { BackgroundQueueProducer } from "../background-queue-types";

const cronWakes = new AsyncLocalStorage<boolean>();
export function withCronWakes<T>(work: () => Promise<T>) {
  return cronWakes.run(true, work);
}
const logger = createLogger("jobs");

/** The earliest future wake requested while a delivery runs. */
type DeliveryWakes = { future: Date | null };
const deliveryWakes = new AsyncLocalStorage<DeliveryWakes>();

/**
 * Run a delivery's work. Its immediate wakes are dropped: the runner drains
 * until an empty round, and the delivery itself continues when its budget
 * ends with work due. Its future wakes join the delivery's one offer.
 */
export async function collectDeliveryWakes<T>(
  work: () => Promise<T>,
): Promise<{ result: T; future: Date | null }> {
  const wakes: DeliveryWakes = { future: null };
  const result = await deliveryWakes.run(wakes, work);
  return { result, future: wakes.future };
}

/** Inside a delivery, redelivery of the unacknowledged permit recovers a crash. */
export const withinDelivery = (): boolean =>
  deliveryWakes.getStore() !== undefined;

export interface PublishOptions {
  readonly source: string;
}

type WakeMessage =
  Parameters<BackgroundQueueProducer["sendBatch"]>[0] extends Iterable<infer M>
    ? M
    : never;

/**
 * Waits between producer attempts. A member's Run can have no other wake, so a transient
 * send failure is retried here and not left for the next hourly tick. The queue's own
 * `maxRetries` cannot help, because a failed send never enqueued anything. The total fits
 * the 30 seconds `waitUntil` allows after a response.
 */
const WAKE_RETRY_DELAYS_MS = [250, 1_000, 4_000];

/** Send a wake, retrying a failed send. Exhaustion leaves the work to the hourly cron. */
async function sendWake(
  queue: BackgroundQueueProducer,
  message: () => WakeMessage,
  log: { source: string; exhausted: string },
  onExhausted?: () => Promise<void>,
) {
  try {
    await retryWithBackoff(() => queue.sendBatch([message()]), {
      delayFor: (outcome, attempt) =>
        outcome.ok ? null : (WAKE_RETRY_DELAYS_MS[attempt] ?? null),
    });
    const fallback = log.source === "kernel.cron-watchdog";
    const source =
      cronWakes.getStore() || fallback
        ? "cron"
        : [
              "kernel.continuation",
              "kernel.next",
              "kernel.due-unclaimed",
            ].includes(log.source)
          ? "continuation"
          : "queue";
    recordWakeMetric({ source, cronFallback: fallback });
  } catch (error) {
    logger.error(log.exhausted, { source: log.source, error });
    await onExhausted?.().catch((reset: unknown) =>
      logger.error("pending wake reset failed", {
        source: log.source,
        error: reset,
      }),
    );
  }
}

/** An immediate permit's recovery token; a failed arm sends the permit without one. */
async function armRecovery(
  source: string,
  at: Date | null,
  ring?: true,
): Promise<{ recovery?: string }> {
  try {
    const { armWakeRecovery } = await import("./wake-recovery");
    const recovery = await armWakeRecovery({
      source,
      at,
      ...(ring ? { ring } : {}),
    });
    return recovery ? { recovery } : {};
  } catch (error) {
    logger.error("wake recovery arm failed", { source, error });
    return {};
  }
}

/**
 * Best-effort permit for intent already committed in Postgres. A `routine`
 * permit (ADR 0030) is tagged so a delivery during quiet hours ends
 * before opening Postgres; the morning mail check drains its work.
 */
export async function wakeKernel(
  options: PublishOptions & {
    queue?: BackgroundQueueProducer;
    routine?: boolean;
  },
) {
  if (withinDelivery() || (options.routine && quietHoursEnd())) return;
  const queue = options.queue ?? getBackgroundQueue();
  if (!queue) return;
  // Only the wake is deferred: callers commit durable intent before getting here.
  // Queue and cron invocations have no request lifetime and still await the send.
  // Normal sends rely on Cloudflare Queues' at-least-once delivery without per-
  // delivery DO recovery RPCs; only an exhausted send arms the DO alarm backstop.
  await afterResponse(async () => {
    await sendWake(
      queue,
      () => ({
        body: {
          version: BACKGROUND_TASK_MESSAGE_VERSION,
          queueType: "background",
          ...(options.routine
            ? { routine: true as const }
            : { admitted: true as const }),
        },
      }),
      {
        source: options.source,
        exhausted: options.routine
          ? "routine wake failed; the next daytime check drains committed work"
          : "wake failed; arming recovery backstop for committed work",
      },
      !options.routine
        ? async () => {
            await armRecovery(options.source, null);
          }
        : undefined,
    );
  });
}

/** Cloudflare Queues' longest delivery delay; anything later waits for the hourly cron. */
const MAX_WAKE_DELAY_SECONDS = 12 * 3_600;
const delaySecondsUntil = (at: Date) =>
  Math.max(0, Math.ceil((at.getTime() - Date.now()) / 1000));

/**
 * A best-effort wake when known work falls due. Inside a delivery a future
 * `at` joins the delivery's offer and a due one is dropped. Otherwise nothing
 * is decided or sent until the caller's transaction on `db` (default: the
 * invocation database) commits: a consumer must not drain before the rows it
 * wakes for are visible, and a rollback must send nothing. Then a due `at` is
 * an immediate wake and a future one is offered (`offerWake`). `ring` also
 * rings companions for parked device work (`ringDueDeviceWork`): a ring permit
 * is always sent, so it never merges into a wake without it, and its callers
 * send it after their commit.
 */
export async function wakeAt(
  at: Date,
  options: PublishOptions & {
    ring?: boolean;
    db?: Database;
    routine?: boolean;
  },
) {
  if (options.ring) return sendRing(at, options.source);
  const delivery = deliveryWakes.getStore();
  // A delivery offers the routine slot from the rows themselves.
  if (delivery && options.routine) return;
  if (delivery) {
    if (at.getTime() > Date.now() && (!delivery.future || at < delivery.future))
      delivery.future = at;
    return;
  }
  const db = options.db ?? (await import("~/server/db")).db;
  await repositoryAfterCommit(db, () =>
    at.getTime() <= Date.now()
      ? wakeKernel({ source: options.source, routine: options.routine })
      : offerWake(at, options.source, { routine: options.routine }),
  );
}

async function sendRing(at: Date, source: string) {
  if (delaySecondsUntil(at) > MAX_WAKE_DELAY_SECONDS) {
    await armRecovery(source, at, true);
    return;
  }
  const queue = getBackgroundQueue();
  if (!queue) return;
  await afterResponse(async () => {
    await sendWake(
      queue,
      () => ({
        body: {
          version: BACKGROUND_TASK_MESSAGE_VERSION,
          queueType: "background",
          ring: true,
        },
        // A retry still lands when the work is due.
        delaySeconds: delaySecondsUntil(at),
      }),
      {
        source,
        exhausted: "device ring wake failed; arming recovery backstop",
      },
      async () => {
        await armRecovery(source, at, true);
      },
    );
  });
}

/**
 * Exactly one future wake is pending (ADR 0029 section 7), held by the
 * household `DB_FRESHNESS` Durable Object. An offer for T sends a delayed
 * permit carrying T only when it moves the pending wake to T, which it may
 * when none is pending, the pending one is due, or it is later than T. Every
 * other offer is covered by the pending wake, whose delivery clears it while
 * it still holds that permit's `at` (`clearDeliveredWakes`) and offers the
 * global next deadline. Stale and duplicate permits therefore end without a
 * successor. An admitted deadline's win arms its recovery in the same
 * Durable Object transaction, so a retried offer wins again with that token.
 *
 * Offers refused while a permit is pending are not remembered: their deadlines
 * rely on that permit's delivery offering the global next deadline. So a lost
 * permit leaves them waiting until its `at` passes and another offer wins, or
 * the hourly cron; a send that exhausts its retries empties the pending wake
 * so a later offer can win, but the deadlines it refused meanwhile wait the
 * same way. Deadline writers that send no wake of their own are bounded the
 * same way: settlements, backoffs and waits written inside a delivery (its
 * offer covers them) and backoffs settled by an in-line producer call outside
 * one.
 */
export async function offerWake(
  at: Date,
  source: string,
  options: { routine?: boolean; emptyTurns?: number } = {},
): Promise<void> {
  const longDelay = delaySecondsUntil(at) > MAX_WAKE_DELAY_SECONDS;
  const queue = getBackgroundQueue();
  if (!queue) return;
  // Only admitted deadlines own the pending wake.
  if (
    options.routine &&
    (longDelay ||
      quietHoursEnd(at) ||
      quietHoursEnd()?.getTime() === at.getTime())
  )
    return;
  await afterResponse(async () => {
    let pending: string | undefined;
    if (!options.routine) {
      try {
        const { offerKernelWake } = await import("./wake-recovery");
        const won = await offerKernelWake({
          at: at.toISOString(),
        });
        if (!won) return;
        pending = won;
      } catch (error) {
        // The wake is still owed; it only cannot be deduplicated.
        logger.error("wake offer failed; sending unrecorded", {
          source,
          error,
        });
      }
    }
    // Deadlines beyond Cloudflare Queues' 12 h cap re-check at the cap and
    // re-offer the remaining delay on arrival, avoiding per-wake DO alarms.
    await sendWake(
      queue,
      () => ({
        body: {
          version: BACKGROUND_TASK_MESSAGE_VERSION,
          queueType: "background",
          ...(!options.routine ? { at: pending ?? at.toISOString() } : {}),
          ...(options.routine ? { routine: true as const } : {}),
          ...(!options.routine && !options.emptyTurns
            ? { admitted: true as const }
            : {}),
          ...(options.emptyTurns ? { emptyTurns: options.emptyTurns } : {}),
        },
        // A retry still lands when the work is due (capped at CF Queues' 12 h max).
        delaySeconds: Math.min(delaySecondsUntil(at), MAX_WAKE_DELAY_SECONDS),
      }),
      {
        source,
        exhausted: options.routine
          ? "delayed routine wake failed; the next daytime check drains this work"
          : "delayed wake failed; arming recovery backstop",
      },
      pending || (!options.routine && !options.emptyTurns)
        ? async () => {
            // Nothing carries this time, so a later offer must be able to win.
            if (pending) await clearDeliveredWakes([pending]);
            if (!options.routine && !options.emptyTurns)
              await armRecovery(source, at);
          }
        : undefined,
    );
  });
}

/**
 * Empty the pending wake when it is the one these permits carried. A failure
 * is logged, not thrown: the stale wake stops blocking offers once it is due.
 */
export async function clearDeliveredWakes(
  delivered: readonly string[],
): Promise<void> {
  if (!delivered.length) return;
  try {
    const { clearKernelWake } = await import("./wake-recovery");
    await clearKernelWake(delivered);
  } catch (error) {
    logger.error("pending wake clear failed", { error });
  }
}

/** Persist using the caller's transaction; the transport carries only a wake. */
export async function publishBackgroundTasks(
  db: Database,
  tasks: readonly BackgroundTaskInput[],
  options: PublishOptions,
): Promise<BackgroundTaskReceipt> {
  if (!tasks.length) return { count: 0 };
  await repositoryTransactionDatabase(db, async (tx) => {
    const parsed = tasks.map((input) => backgroundTaskSchema.parse(input));
    const embeddingTasks = [
      ...new Map(
        parsed
          .filter((task) => task.kind === "entity-embedding.refresh")
          .map((task) => [`${task.entityKind}:${task.entityId}`, task]),
      ).values(),
    ];
    if (embeddingTasks.length) {
      const { scheduleEmbeddingSync, schedulePhotoEmbeddingSync } =
        await import("./embedding");
      const { prepareSearchDocuments, publishPreparedSearchDocuments } =
        await import("~/server/generic/search/repo/search-document");
      for (let offset = 0; offset < embeddingTasks.length; offset += 200) {
        const prepared = await prepareSearchDocuments(
          tx,
          embeddingTasks.slice(offset, offset + 200),
        );
        await publishPreparedSearchDocuments(tx, prepared);
      }
      await scheduleEmbeddingSync(tx, { memberRequested: true });
      if (embeddingTasks.some((task) => task.entityKind === "image")) {
        await schedulePhotoEmbeddingSync(tx, { memberRequested: true });
      }
    }
    for (const task of parsed) {
      if (task.kind === "entity-embedding.refresh") continue;
      if (task.kind === "maintenance.purchase-discovery") {
        const { mailboxDiscoveryPass, purchaseDiscoveryPass } =
          await import("../purchase-discovery-pass");
        const { startPass } = await import("~/server/kernel/api");
        if (await startPass(tx, purchaseDiscoveryPass))
          await startPass(tx, mailboxDiscoveryPass);
        continue;
      }
      if (task.kind === "calendar-feed.mark-dirty") {
        const { calendarInvalidatePass } =
          await import("../calendar-invalidate-pass");
        const { startPass } = await import("~/server/kernel/api");
        await startPass(tx, calendarInvalidatePass, {
          key: task.origin,
          cursor: { origin: task.origin, reason: task.reason },
        });
        continue;
      }
      const { startPass } = await import("~/server/kernel/api");
      await startPass(tx, "location.inventory", {
        key: task.locationId,
        runId: task.runId,
        cursor: {
          locationId: task.locationId,
          ...(task.runId ? { runId: task.runId } : {}),
        },
      });
    }
    if (
      parsed.some(
        (task) =>
          task.kind !== "maintenance.purchase-discovery" &&
          task.kind !== "calendar-feed.mark-dirty",
      )
    )
      await runAfterCommit(tx, () => wakeKernel(options));
  });
  return { count: tasks.length };
}

export async function enqueueBackgroundTask(
  task: BackgroundTaskInput,
  options: PublishOptions & { queue?: BackgroundQueueProducer },
): Promise<boolean> {
  const { db } = await import("~/server/db");
  await publishBackgroundTasks(db, [task], options);
  return true;
}

export async function publishInBackground(
  db: Database,
  tasks: readonly BackgroundTaskInput[],
  options: PublishOptions,
): Promise<void> {
  await publishBackgroundTasks(db, tasks, options);
}

export type BackgroundTaskPublisher = (
  db: Database,
  tasks: readonly BackgroundTaskInput[],
  options: PublishOptions,
) => Promise<BackgroundTaskReceipt | void>;
