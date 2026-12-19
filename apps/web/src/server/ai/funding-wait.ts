import type { RunId } from "@cubby/schemas/identifiers";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { FUNDING_SOURCE_IDS } from "@cubby/schemas/values/ai/funding";
import { sql } from "drizzle-orm";

import {
  countFundingWaitingImageJobs,
  wakeFundingWaitingImageJobs,
} from "~/domains/image-processing/server/repo/image-processing-history";
import * as discovery from "~/domains/run/server/repo/execution-context";
import { pauseForFunding } from "~/domains/run/server/repo/execution-context";
import * as imports from "~/domains/run/server/repo/run-control";
import {
  AiBudgetExhaustedError,
  paidFundingStopMessage,
  readAiBudget,
} from "~/server/ai/budget";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  clearCronProviderGate,
  getCronGateStub,
  recordCronProviderOutcome,
} from "~/server/machinery/cron-gate/client";

import { readAiFundingSources } from "./funding-sources";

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
    await pauseForFunding(db, runId, stop, generation);
    // Exclude `mail_reclassify` because `mailReclassificationCheckpoint` is a strict Zod object.
    await repositoryQueries(db).execute(sql`
      UPDATE "Run" r
      SET progress = coalesce(r.progress, '{}'::jsonb) || jsonb_build_object('fundingWaitUntil', ${stop.until.toISOString()}::text)
      WHERE r.id = ${runId}::uuid
        AND r.purpose <> ${runPurpose.enum.mail_reclassify}
        AND r.status = ${runStatus.enum.paused_auth}
        AND r."failureCode" = ${"execution_limit"}
        AND ${notDeleted("r")}
        AND r."retiredAt" IS NULL`);
  }
  await recordCronProviderOutcome(getCronGateStub(), "ai:gateway", {
    kind: "funding",
    retryAfterMs: Math.max(0, stop.until.getTime() - Date.now()),
  }).catch(() => {
    // SILENT: Best-effort funding backoff on CronGateDO.
  });
  return stop;
}

type FundingWakeOptions = {
  includedAvailable: boolean;
};

type FundingWait = {
  name: "runs" | "images";
  count(db: Database, now: Date): Promise<number>;
  wake(db: Database, now: Date, options: FundingWakeOptions): Promise<number>;
};

/** A funding change counts and releases the same rows, in wake order. */
const fundingWaiters: readonly FundingWait[] = [
  {
    name: "runs",
    async count(db, now) {
      const counts = await Promise.all([
        imports.countFundingStoppedImports(db, now),
        discovery.countFundingPausedDiscovery(db, now),
      ]);
      return counts[0] + counts[1];
    },
    async wake(db, now, options) {
      return (
        (await imports.redispatchFundingPausedImports(db, now, options)) +
        (await discovery.releaseFundingPausedDiscovery(db, now))
      );
    },
  },
  {
    name: "images",
    count: async (db) => countFundingWaitingImageJobs(db),
    wake: async (db, now) => wakeFundingWaitingImageJobs(db, now),
  },
];

export async function readFundingWaits(db: Database, now = new Date()) {
  const counts = await Promise.all(
    fundingWaiters.map(async (entry) => ({
      name: entry.name,
      count: await entry.count(db, now),
    })),
  );
  const total = { runs: 0, work: 0 };
  for (const item of counts) {
    if (item.name === "runs") total.runs += item.count;
    else total.work += item.count;
  }
  return total;
}

export async function fundingWakeOptions(now: Date) {
  const sources = await readAiFundingSources({ now });
  const includedAvailable = FUNDING_SOURCE_IDS.some(
    (id) => id !== "paid" && sources[id].availability.usable,
  );
  if (!includedAvailable && !sources.paid.availability.usable) return null;
  return { includedAvailable };
}

export async function resumeFundingPausedRuns(db: Database, now = new Date()) {
  const options = await fundingWakeOptions(now);
  if (!options) return 0;
  let woken = 0;
  try {
    for (const entry of fundingWaiters)
      woken += await entry.wake(db, now, options);
  } finally {
    await clearCronProviderGate(
      getCronGateStub(),
      "ai:gateway",
      now.getTime(),
    ).catch(() => {
      // SILENT: Best-effort CronGateDO funding clear.
    });
  }
  return woken;
}
