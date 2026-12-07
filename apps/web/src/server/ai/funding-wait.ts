import type { RunId } from "@cubby/schemas/identifiers";
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { sql } from "drizzle-orm";

import {
  AiBudgetExhaustedError,
  paidFundingStopMessage,
  readAiBudget,
} from "~/server/ai/budget";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { releaseFundingWaits } from "~/server/kernel/api";
import { retryDoCall } from "~/server/lib/do-retry";
import {
  getProviderGateStub,
  noteHouseholdMachineryParkedCause,
  wakeMachineryByCause,
} from "~/server/machinery/client";

/** Preserve the raw refusal and fence a stale Run report when given its generation. */
export async function stopForFunding(
  db: Database,
  runId: RunId | undefined,
  raw: string,
  generation?: string | null,
) {
  const status = await readAiBudget(db);
  const stop = new AiBudgetExhaustedError(
    status,
    paidFundingStopMessage(raw, status),
  );
  if (runId) {
    await (
      await import("~/server/domains/run/repo/execution-context")
    ).pauseForFunding(db, runId, stop, generation);
    // Stamp frozen funding deadline for RunDO-hosted Runs (commitSeq IS NOT NULL)
    // so fundingWaitUntilSql and pendingFundingResumeAt observe it without a Pass row.
    // Exclude `mail_reclassify` because `mailReclassificationCheckpoint` is a strict Zod object.
    await repositoryQueries(db).execute(sql`
      UPDATE "Run" r
      SET progress = coalesce(r.progress, '{}'::jsonb) || jsonb_build_object('fundingWaitUntil', ${stop.until.toISOString()}::text)
      WHERE r.id = ${runId}::uuid
        AND r."commitSeq" IS NOT NULL
        AND r.purpose <> ${runPurpose.enum.mail_reclassify}
        AND r.status = ${runStatus.enum.paused_auth}
        AND r."failureCode" = ${"execution_limit"}
        AND ${notDeleted("r")}
        AND r."retiredAt" IS NULL`);
  }
  await noteHouseholdMachineryParkedCause("funding");
  return stop;
}

type FundingWait = {
  name: "runs" | "images" | "kernel";
  count(db: Database, now: Date): Promise<number>;
  wake(db: Database, now: Date): Promise<number>;
};

/** A funding change counts and releases the same rows, in wake order. */
const fundingWaiters: readonly FundingWait[] = [
  {
    name: "kernel",
    async count(db) {
      const result = await repositoryQueries(db).execute<{
        n: number;
      }>(sql`SELECT count(*)::int AS n FROM "Ask"
        WHERE state = ${askState.enum.queued}
          AND "waitCause" = ${kernelWaitCause.enum.funding}
          AND "cancelledAt" IS NULL`);
      return result.rows[0]?.n ?? 0;
    },
    async wake(db, now) {
      return releaseFundingWaits(db, now);
    },
  },
  {
    name: "runs",
    async count(db, now) {
      const [imports, discovery] = await Promise.all([
        import("~/server/domains/run/repo/run-control"),
        import("~/server/domains/run/repo/execution-context"),
      ]);
      const counts = await Promise.all([
        imports.countFundingStoppedImports(db, now),
        discovery.countFundingPausedDiscovery(db, now),
      ]);
      return counts[0] + counts[1];
    },
    async wake(db, now) {
      const [imports, discovery] = await Promise.all([
        import("~/server/domains/run/repo/run-control"),
        import("~/server/domains/run/repo/execution-context"),
      ]);
      return (
        (await imports.redispatchFundingPausedImports(db, now)) +
        (await discovery.releaseFundingPausedDiscovery(db, now))
      );
    },
  },
  {
    name: "images",
    count: async (db) =>
      (
        await import("~/server/domains/image-processing/repo/image-processing-history")
      ).countFundingWaitingImageJobs(db),
    wake: async (db) =>
      (
        await import("~/server/domains/image-processing/repo/image-processing-history")
      ).wakeFundingWaitingImageJobs(db),
  },
];

export async function readFundingWaits(db: Database, now = new Date()) {
  const counts = await Promise.all(
    fundingWaiters.map(async (entry) => ({
      name: entry.name,
      count: await entry.count(db, now),
    })),
  );
  return counts.reduce(
    (total, item) =>
      item.name === "runs"
        ? { ...total, runs: total.runs + item.count }
        : { ...total, work: total.work + item.count },
    { runs: 0, work: 0 },
  );
}

export async function resumeFundingPausedRuns(db: Database, now = new Date()) {
  const { readAiFundingSources } = await import("./funding");
  const sources = await readAiFundingSources({ now });
  if (!Object.values(sources).some((source) => source.availability.usable))
    return 0;
  let woken = 0;
  let failed = true;
  try {
    const { runsWoken, passesWoken } = await wakeMachineryByCause({
      causes: ["funding"],
      now: now.getTime(),
    });
    woken += runsWoken + passesWoken;
    for (const entry of fundingWaiters) woken += await entry.wake(db, now);
    failed = false;
  } finally {
    // A failing waiter may follow another's committed release.
    if (woken || failed) {
      await (await import("~/server/kernel/wake")).wakeAfterCommit(db);
    }
    const aiGate = getProviderGateStub("ai:gateway");
    if (aiGate) {
      await retryDoCall(() => aiGate.clearGate(now.getTime()), {
        maxAttempts: 2,
      }).catch(() => {
        // SILENT: Best-effort ProviderGate clear; RunDOs also have their own retry alarms.
      });
    }
  }
  return woken;
}
