import { backgroundTaskMessageSchema } from "@cubby/schemas/queue-messages";
import { sql, type SQL } from "drizzle-orm";

import type { UnparsedError } from "~/lib/error-utils";
import type { Database } from "~/server/db";

import type { BackgroundQueueBatch } from "../background-queue-types";
import {
  clearDeliveredWakes,
  collectDeliveryWakes,
  offerWake,
  wakeKernel,
} from "./publish";

export interface BackgroundQueueConsumerPorts {
  readonly captureException: (error: UnparsedError) => void;
  readonly afterSuccess?: () => Promise<void>;
}

const fromIso = (at: string | null | undefined) => (at ? new Date(at) : null);
const earliestOf = (times: readonly (Date | null)[]) =>
  times.reduce<Date | null>(
    (earliest, at) => (at && (!earliest || at < earliest) ? at : earliest),
    null,
  );
/**
 * `kernelNextSql` counts only rows a runner claim selects, so a drained runner
 * that still sees due work met a row that became free without a writer after
 * its last claim (a backoff, wait or claim deadline passing, or a sent Ask's
 * claim lapsing after `expireAsks` ran) or one a concurrent transaction held
 * locked, whose writer wakes for any work it commits. An immediate permit could
 * spin on the lock, so the retry waits.
 */
const DUE_UNCLAIMED_RETRY_MS = 15_000;

/** An admitted deadline owns the singleton wake. Independent first starts use daytime permits. */
export async function handleBackgroundQueueBatch(
  db: Database,
  batch: BackgroundQueueBatch,
  ports: BackgroundQueueConsumerPorts,
) {
  const { runProductionKernel } = await import("~/server/kernel/api");
  const { KERNEL_SLICE_MS, kernelNextSql } =
    await import("~/server/kernel/runner");
  const { productionKernel } = await import("~/server/kernel/kernel");
  const { repositoryQueries } =
    await import("~/server/db/repository-access.boundary");
  try {
    const bodies = batch.messages.map(
      (message) => backgroundTaskMessageSchema.safeParse(message.body).data,
    );
    const emptyTurns = Math.max(
      0,
      ...bodies.map((body) => body?.emptyTurns ?? 0),
    );
    const recoveryBatches = bodies.flatMap((body) =>
      body?.recoveryBatch ? [body.recoveryBatch] : [],
    );
    const replayed = recoveryBatches.flatMap((batch) => batch.wakes);
    await clearDeliveredWakes(db, [
      ...bodies.flatMap((body) => (body?.at && !body.routine ? [body.at] : [])),
      ...replayed.flatMap((wake) => (wake.at ? [wake.at] : [])),
    ]);
    if (bodies.some((body) => body?.ring) || replayed.some((wake) => wake.ring))
      await (
        await import("~/server/domains/image-processing/repo/image-processing-ring")
      ).ringDueDeviceWork(db);
    const { result, future } = await collectDeliveryWakes(async () => {
      const { ran, exhausted } = await runProductionKernel(db, {
        budgetMs: KERNEL_SLICE_MS,
      });
      let alertAt: Date | null;
      try {
        const { dispatchBackgroundAlerts } =
          await import("~/server/generic/push/repo/delivery");
        alertAt = await dispatchBackgroundAlerts(db);
      } catch (error) {
        ports.captureException(error);
        alertAt = null; // The next daytime check retries dispatch after a failed scan.
      }
      return { ran, exhausted, alertAt };
    });
    const { registry } = await productionKernel();
    const iso = (at: SQL) =>
      sql`to_char((${at}), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
    const kernel = await repositoryQueries(db).execute<{
      immediate: string | null;
      routine: string | null;
    }>(
      sql`SELECT ${iso(await kernelNextSql(registry, { only: "immediate" }))} AS immediate,
        ${iso(await kernelNextSql(registry, { only: "routine" }))} AS routine`,
    );
    const immediate = earliestOf([
      fromIso(kernel.rows[0]?.immediate),
      result.alertAt,
      future,
    ]);
    const routine = fromIso(kernel.rows[0]?.routine);
    const now = Date.now();
    // One immediate continuation drains both classes.
    const continuing =
      result.exhausted && !!immediate && immediate.getTime() <= now;
    for (const [next, isRoutine] of [
      [immediate, false],
      [routine, true],
    ] as const) {
      if (!next) continue;
      const options = { routine: isRoutine };
      if (next.getTime() > now)
        await offerWake(db, next, "kernel.next", options);
      else if (result.exhausted) {
        if (!isRoutine || !continuing)
          await wakeKernel({ source: "kernel.continuation", ...options });
      } else if (result.ran || emptyTurns < 4)
        await offerWake(
          db,
          new Date(
            now +
              DUE_UNCLAIMED_RETRY_MS *
                2 ** (result.ran ? 0 : emptyTurns) *
                (0.75 + Math.random() / 2),
          ),
          "kernel.due-unclaimed",
          { ...options, emptyTurns: result.ran ? 1 : emptyTurns + 1 },
        );
    }
    const recovery = bodies.flatMap((body) =>
      body?.recovery ? [body.recovery] : [],
    );
    if (recovery.length || recoveryBatches.length) {
      const { ackWakeRecovery } = await import("./wake-recovery");
      await Promise.all([
        ackWakeRecovery(recovery),
        ...recoveryBatches.map(({ id, wakes }) =>
          ackWakeRecovery(
            wakes.map((wake) => wake.token),
            id,
          ),
        ),
      ]).catch((error: unknown) => ports.captureException(error));
    }
    for (const message of batch.messages) message.ack();
    if (result.ran) await ports.afterSuccess?.();
  } catch (error) {
    ports.captureException(error);
    for (const message of batch.messages) message.retry({ delaySeconds: 30 });
  }
}
