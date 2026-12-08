import { drainProgress } from "@cubby/schemas/kernel/background-work";
import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  admissionClockOffset,
  householdLocalDate,
  quietHoursEnd,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { runProductionKernel } from "~/server/kernel/api";
import { ClaimLapsedError, drainWorkState } from "~/server/kernel/claim";
import { touchDrainWork, withExplicitDrain } from "~/server/kernel/context";
import { definePass } from "~/server/kernel/define";
import { productionKernel } from "~/server/kernel/kernel";
import {
  KERNEL_BACKGROUND_MAX_ROUNDS,
  KERNEL_SLICE_MS,
} from "~/server/kernel/runner";
import { retryDoCall } from "~/server/lib/do-retry";
import { call, leased, runEffect } from "~/server/lib/effect-runtime";
import {
  getHouseholdMachineryStub,
  getRunStub,
  hasRunActorBinding,
  isRunActorHostedPurpose,
} from "~/server/machinery/client";
import type { DrainProgressState } from "~/server/machinery/household/rpc";
import { startMailCheck } from "~/server/worker/mail-check";

const DRAIN_PASS = "household.drain";

const cursorSchema = drainProgress.extend({
  pending: z
    .array(
      z.object({
        kind: z.enum(["pass", "ask", "scope"]),
        name: z.string(),
        key: z.string(),
      }),
    )
    .optional(),
});

export const drainPass = definePass({
  name: DRAIN_PASS,
  routinePriority: true,
  separateFromDrain: true,
  activeStart: "restart-now",
  async run(db, raw, claim) {
    const { pending, ...progress } = cursorSchema.parse(raw);
    return runEffect(
      leased(
        30_000,
        call(() => claim.renew()),
        call(async () => {
          return withExplicitDrain(async () => {
            for (const work of pending ?? [])
              touchDrainWork(work.kind, work.name, work.key);
            const { registry } = await productionKernel();
            if (progress.phase === "admitting") {
              const requestedAt = new Date(
                Date.parse(progress.startedAt) + admissionClockOffset(),
              );
              const localDay = householdLocalDate(requestedAt);
              const morning = quietHoursEnd(requestedAt);
              const day =
                morning && householdLocalDate(morning) === localDay
                  ? shiftPlainDate(localDay, -1)
                  : localDay;
              await startMailCheck(db, {
                day,
                claim,
                admitted: (tx) =>
                  claim.checkpoint(tx, { ...progress, phase: "draining" }),
              });
            }
            if (!(await claim.renew())) throw new ClaimLapsedError();
            const result = await runProductionKernel(db, {
              budgetMs: KERNEL_SLICE_MS,
              maxRounds: KERNEL_BACKGROUND_MAX_ROUNDS,
            });
            if (quietHoursEnd() && hasRunActorBinding()) {
              await admitQuietHoursHostedRuns(db);
            }
            const state = await drainWorkState(db, registry);
            const next =
              !result.exhausted && state.at ? new Date(state.at) : undefined;
            const continuing =
              result.exhausted || state.runnable > 0 || next !== undefined;
            return {
              done: !continuing,
              ...(continuing &&
                next && { availableAt: next, waitCause: "in_flight" as const }),
              cursor: {
                ...progress,
                phase: continuing ? "draining" : "idle",
                processed: progress.processed + result.ran,
                ...(continuing ? { pending: state.pending } : {}),
              },
            };
          });
        }),
      ),
    );
  },
});

async function admitQuietHoursHostedRuns(db: Database): Promise<void> {
  const machinery = getHouseholdMachineryStub();
  let runIds: string[] = [];
  let machineryReadSucceeded = false;
  if (machinery) {
    try {
      const active: ActiveRunSummary[] = await retryDoCall(
        async (): Promise<ActiveRunSummary[]> =>
          machinery.listRuns({ includeFinished: false, limit: 200 }),
        { maxAttempts: 2 },
      );
      machineryReadSucceeded = true;
      runIds = active
        .filter(
          (entry) =>
            isRunActorHostedPurpose(entry.purpose) &&
            entry.status !== "completed" &&
            entry.status !== "failed" &&
            entry.status !== "cancelled" &&
            (entry.waitingCause === "quiet_hours" || entry.yieldedToDaylight),
        )
        .map((entry) => entry.runId);
    } catch {
      // SILENT: Fall back to Neon lookup only when HouseholdMachineryDO is unreachable.
    }
  }
  if (!machineryReadSucceeded) {
    const { rows } = await repositoryQueries(db).execute<{ id: string }>(sql`
      SELECT r.id::text AS id FROM "Run" r
      WHERE r."commitSeq" IS NOT NULL
        AND r.purpose IN (
          ${runPurpose.enum.shop_sync},
          ${runPurpose.enum.mail_discovery},
          ${runPurpose.enum.mail_import},
          ${runPurpose.enum.photo_inventory},
          ${runPurpose.enum.sweep},
          ${runPurpose.enum.maintenance},
          ${runPurpose.enum.mail_reclassify}
        )
        AND r.status = ${runStatus.enum.running}
        AND ${notDeleted("r")}
        AND r."retiredAt" IS NULL
      LIMIT 50`);
    for (const row of rows) {
      const stub = getRunStub(row.id);
      if (!stub) continue;
      try {
        const state = await stub.state();
        if (state.status === "parked" && state.waitCause === "quiet_hours") {
          runIds.push(row.id);
        }
      } catch {
        // SILENT: Best-effort state probe during explicit drain.
      }
    }
  }
  await Promise.allSettled(
    runIds.map(async (runId) => {
      const stub = getRunStub(runId);
      if (!stub) return;
      await retryDoCall(() => stub.wake("drain"), { maxAttempts: 2 });
    }),
  );
}

export async function readDrainProgress(_db?: Database) {
  const stub = getHouseholdMachineryStub();
  if (!stub) return null;
  const progress = await retryDoCall(
    async (): Promise<DrainProgressState | null> => stub.drainProgress(),
    { maxAttempts: 2 },
  );
  return progress ? drainProgress.parse(progress) : null;
}
