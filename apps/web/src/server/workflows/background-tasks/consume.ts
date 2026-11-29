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

const BUDGET_MS = 20_000;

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

/**
 * The kernel rows own retries. A permit runs the kernel, then offers each
 * class's next deadline through that class's pending wake (`offerWake`):
 * immediate work through `KernelWake.at`, routine work (ADR 0030), which
 * counts only inside the admitting work window, through `routineAt`. Any
 * permit, tagged, untagged or from an older deploy, drains every claimable
 * row, so a mixed batch recovers both classes.
 */
export async function handleBackgroundQueueBatch(
  db: Database,
  batch: BackgroundQueueBatch,
  ports: BackgroundQueueConsumerPorts,
) {
  const { runProductionKernel } = await import("~/server/kernel/api");
  const { kernelNextSql } = await import("~/server/kernel/runner");
  const { productionKernel } = await import("~/server/kernel/kernel");
  const { repositoryQueries } =
    await import("~/server/db/repository-access.boundary");
  try {
    const bodies = batch.messages.map(
      (message) => backgroundTaskMessageSchema.safeParse(message.body).data,
    );
    if (bodies.some((body) => body?.opening)) {
      const { admittingWorkWindow } =
        await import("~/server/kernel/work-window");
      const window = await admittingWorkWindow();
      if (
        window &&
        bodies.some((body) => body?.opening === window.occurrence)
      ) {
        const { startWindowPasses } =
          await import("~/server/worker/window-opening");
        await startWindowPasses(db, window);
      }
    }
    const recoveryBatches = bodies.flatMap((body) =>
      body?.recoveryBatch ? [body.recoveryBatch] : [],
    );
    const replayed = recoveryBatches.flatMap((batch) => batch.wakes);
    await clearDeliveredWakes(db, [
      ...bodies.flatMap((body) => (body?.at && !body.routine ? [body.at] : [])),
      ...replayed.flatMap((wake) => (wake.at ? [wake.at] : [])),
    ]);
    await clearDeliveredWakes(
      db,
      bodies.flatMap((body) => (body?.at && body.routine ? [body.at] : [])),
      { routine: true },
    );
    if (bodies.some((body) => body?.ring) || replayed.some((wake) => wake.ring))
      await (
        await import("~/server/domains/image-processing/repo/image-processing-ring")
      ).ringDueDeviceWork(db);
    const { result, future } = await collectDeliveryWakes(async () => {
      const { ran, exhausted } = await runProductionKernel(db, {
        budgetMs: BUDGET_MS,
        rulesCheck: false,
      });
      let alertAt: Date | null;
      try {
        const { dispatchBackgroundAlerts } =
          await import("~/server/generic/push/repo/delivery");
        alertAt = await dispatchBackgroundAlerts(db);
      } catch (error) {
        ports.captureException(error);
        alertAt = new Date(Date.now() + 60_000);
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
      } else
        await offerWake(
          db,
          new Date(now + DUE_UNCLAIMED_RETRY_MS),
          "kernel.due-unclaimed",
          options,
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
