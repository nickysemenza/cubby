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
 * A drained runner can still see due work that became free after its last claim,
 * a remaining late-answer recovery batch, or work a concurrent writer held
 * locked. An immediate permit could spin on the lock, so the retry waits.
 */
const DUE_UNCLAIMED_RETRY_MS = 15_000;

/** An admitted deadline owns the pending future wake. Independent first starts use daytime permits. */
export async function handleBackgroundQueueBatch(
  db: Database,
  batch: BackgroundQueueBatch,
  ports: BackgroundQueueConsumerPorts,
) {
  const { runDispatchedPass, runProductionKernel } =
    await import("~/server/kernel/api");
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
    await clearDeliveredWakes([
      ...bodies.flatMap((body) => (body?.at && !body.routine ? [body.at] : [])),
      ...replayed.flatMap((wake) => (wake.at ? [wake.at] : [])),
    ]);
    const hasRing =
      bodies.some((body) => body?.ring) || replayed.some((wake) => wake.ring);
    const hasScheduledWake =
      bodies.some((body) => Boolean(body?.at) && !body?.routine) ||
      replayed.some((wake) => Boolean(wake.at));
    if (hasRing)
      await (
        await import("~/server/domains/image-processing/repo/image-processing-ring")
      ).ringDueDeviceWork(db);
    const dispatchPasses = [
      ...new Map(
        bodies
          .flatMap((body) => body?.dispatchPasses ?? [])
          .map((target) => [
            `${target.name}\u0000${target.key}\u0000${target.token}`,
            target,
          ]),
      ).values(),
    ];
    const dirtySeqs = bodies.flatMap((body) =>
      body?.dirtySeq !== undefined ? [body.dirtySeq] : [],
    );
    const maxDirtySeq =
      dirtySeqs.length > 0 ? Math.max(...dirtySeqs) : undefined;
    let shouldDrainScopes =
      dispatchPasses.length === 0 ||
      bodies.some((body) => !body?.dispatchPasses || body.drainScopes === true);
    let drainStartedAtMs: number | undefined;
    const { registry } = await productionKernel();
    const { result, future } = await collectDeliveryWakes(async () => {
      let passesRan = 0;
      if (dispatchPasses.length > 0) {
        const { kernelSliceDeadline, withWorkContext } =
          await import("~/server/kernel/context");
        const batchDeadline = Date.now() + KERNEL_SLICE_MS;
        await withWorkContext(async () => {
          for (let i = 0; i < dispatchPasses.length; i++) {
            const target = dispatchPasses[i]!;
            const remainingPasses = dispatchPasses.length - i;
            const remainingMs = Math.max(0, batchDeadline - Date.now());
            const passShareMs =
              remainingPasses > 1
                ? Math.max(2_000, Math.floor(remainingMs / remainingPasses))
                : remainingMs;
            const passDeadline = Math.min(
              batchDeadline,
              Date.now() + passShareMs,
            );
            const ranPass = await kernelSliceDeadline.run(passDeadline, () =>
              runDispatchedPass(db, registry, target),
            );
            if (ranPass) passesRan++;
          }
        });
      }
      shouldDrainScopes = shouldDrainScopes || passesRan > 0;
      if (shouldDrainScopes) {
        drainStartedAtMs = Date.now();
      }
      const kernelResult = shouldDrainScopes
        ? await runProductionKernel(db, {
            budgetMs: KERNEL_SLICE_MS,
          })
        : { ran: 0, exhausted: false };
      const ran = passesRan + kernelResult.ran;
      const exhausted = kernelResult.exhausted;
      let alertAt: Date | null = null;
      if (ran > 0 || hasRing || hasScheduledWake) {
        try {
          const { dispatchBackgroundAlerts } =
            await import("~/server/generic/push/repo/delivery");
          alertAt = await dispatchBackgroundAlerts(db);
        } catch (error) {
          ports.captureException(error);
          alertAt = null; // The next daytime check retries dispatch after a failed scan.
        }
      }
      return { ran, exhausted, alertAt };
    });
    const now = Date.now();
    let immediate: Date | null = null;
    let routine: Date | null = null;
    let continuing = false;
    if (shouldDrainScopes) {
      const iso = (at: SQL) =>
        sql`to_char((${at}), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
      const kernel = await repositoryQueries(db).execute<{
        immediate: string | null;
        routine: string | null;
      }>(
        sql`SELECT ${iso(await kernelNextSql(registry, { only: "immediate" }))} AS immediate,
          ${iso(await kernelNextSql(registry, { only: "routine" }))} AS routine`,
      );
      immediate = earliestOf([
        fromIso(kernel.rows[0]?.immediate),
        result.alertAt,
        future,
      ]);
      routine = fromIso(kernel.rows[0]?.routine);
      // One immediate continuation drains both classes.
      continuing =
        result.exhausted && !!immediate && immediate.getTime() <= now;
      for (const [next, isRoutine] of [
        [immediate, false],
        [routine, true],
      ] as const) {
        if (!next) continue;
        const options = { routine: isRoutine };
        if (next.getTime() > now) await offerWake(next, "kernel.next", options);
        else if (result.exhausted) {
          if (!isRoutine || !continuing)
            await wakeKernel({ source: "kernel.continuation", ...options });
        } else if (result.ran || emptyTurns < 4)
          await offerWake(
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
    } else {
      const next = earliestOf([result.alertAt, future]);
      if (next) {
        if (next.getTime() > now) await offerWake(next, "kernel.next");
        else await wakeKernel({ source: "kernel.next" });
      }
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
    if (shouldDrainScopes) {
      const { markHouseholdMachineryDirtyDrained } =
        await import("~/server/machinery/client");
      const dueUnclaimedRetryMs =
        DUE_UNCLAIMED_RETRY_MS * 2 ** (result.ran ? 0 : emptyTurns);
      const nextImmediateAtMs = immediate
        ? immediate.getTime() > now
          ? immediate.getTime()
          : continuing
            ? null
            : result.ran || emptyTurns < 4
              ? now + dueUnclaimedRetryMs
              : null
        : null;
      const nextRoutineAtMs = routine
        ? routine.getTime() > now
          ? routine.getTime()
          : result.exhausted
            ? now
            : result.ran || emptyTurns < 4
              ? now + dueUnclaimedRetryMs
              : null
        : null;
      await markHouseholdMachineryDirtyDrained({
        now,
        ...(maxDirtySeq !== undefined ? { dirtySeq: maxDirtySeq } : {}),
        drainStartedAtMs,
        nextImmediateAtMs,
        nextRoutineAtMs,
        exhausted: continuing,
      });
    }
    if (result.ran) await ports.afterSuccess?.();
  } catch (error) {
    ports.captureException(error);
    for (const message of batch.messages) message.retry({ delaySeconds: 30 });
  }
}
