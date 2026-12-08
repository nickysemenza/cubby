import { backgroundTaskMessageSchema } from "@cubby/schemas/queue-messages";
import { sql, type SQL } from "drizzle-orm";

import type { UnparsedError } from "~/lib/error-utils";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ringDueDeviceWork } from "~/server/domains/image-processing/repo/image-processing-ring";
import { dispatchBackgroundAlerts } from "~/server/generic/push/repo/delivery";
import { runDispatchedPass, runProductionKernel } from "~/server/kernel/api";
import { withBackgroundStatementTimeout } from "~/server/kernel/claim";
import { kernelSliceDeadline, withWorkContext } from "~/server/kernel/context";
import { productionKernel } from "~/server/kernel/kernel";
import { workAdmissionQuietHoursEnd } from "~/server/kernel/quiet-hours";
import {
  KERNEL_BACKGROUND_MAX_ROUNDS,
  KERNEL_SLICE_MS,
  kernelNextSql,
} from "~/server/kernel/runner";
import { markHouseholdMachineryDirtyDrained } from "~/server/machinery/client";

import type { BackgroundQueueBatch } from "../background-queue-types";
import { ackWakeRecovery } from "./wake-recovery";
import {
  clearDeliveredWakes,
  collectDeliveryWakes,
  offerWake,
  wakeKernel,
} from "./wake-transport";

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
/** Leave a minimum remainder before starting scope draining after dispatched passes. */
const MIN_KERNEL_REMAINDER_MS = 1_000;

/** An admitted deadline owns the pending future wake. Independent first starts use daytime permits. */
export async function handleBackgroundQueueBatch(
  db: Database,
  batch: BackgroundQueueBatch,
  ports: BackgroundQueueConsumerPorts,
) {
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
    if (hasRing) await ringDueDeviceWork(db);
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
    let routineAdmittedAtDrainStart = false;
    const { registry } = await productionKernel();
    const { result, future } = await collectDeliveryWakes(async () => {
      // One shared slice deadline governs both dispatched passes and scope
      // draining so a batch with passes never consumes 2x KERNEL_SLICE_MS in
      // one placed Worker invocation.
      const sliceDeadline = Date.now() + KERNEL_SLICE_MS;
      let passesRan = 0;
      if (dispatchPasses.length > 0) {
        await withWorkContext(async () => {
          for (let i = 0; i < dispatchPasses.length; i++) {
            const target = dispatchPasses[i]!;
            const remainingPasses = dispatchPasses.length - i;
            const remainingMs = Math.max(0, sliceDeadline - Date.now());
            const passShareMs =
              remainingPasses > 1
                ? Math.floor(remainingMs / remainingPasses)
                : remainingMs;
            const passDeadline = Math.min(
              sliceDeadline,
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
        routineAdmittedAtDrainStart = workAdmissionQuietHoursEnd() === null;
      }
      const remainingKernelBudgetMs = Math.max(0, sliceDeadline - Date.now());
      const kernelResult = shouldDrainScopes
        ? dispatchPasses.length > 0 &&
          remainingKernelBudgetMs < MIN_KERNEL_REMAINDER_MS
          ? { ran: 0, exhausted: true }
          : await runProductionKernel(db, {
              budgetMs:
                dispatchPasses.length > 0
                  ? remainingKernelBudgetMs
                  : KERNEL_SLICE_MS,
              maxRounds: KERNEL_BACKGROUND_MAX_ROUNDS,
            })
        : { ran: 0, exhausted: false };
      const ran = passesRan + kernelResult.ran;
      const exhausted = kernelResult.exhausted;
      let alertAt: Date | null = null;
      if (ran > 0 || hasRing || hasScheduledWake) {
        try {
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
      const [immediateSql, routineSql] = await Promise.all([
        kernelNextSql(registry, { only: "immediate" }),
        kernelNextSql(registry, { only: "routine" }),
      ]);
      const kernel = await withBackgroundStatementTimeout(db, (tx) =>
        repositoryQueries(tx).execute<{
          immediate: string | null;
          routine: string | null;
        }>(
          sql`SELECT ${iso(immediateSql)} AS immediate,
            ${iso(routineSql)} AS routine`,
        ),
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
        routineDrained:
          routineAdmittedAtDrainStart && workAdmissionQuietHoursEnd() === null,
      });
    }
    if (result.ran) await ports.afterSuccess?.();
  } catch (error) {
    ports.captureException(error);
    for (const message of batch.messages) message.retry({ delaySeconds: 30 });
  }
}
