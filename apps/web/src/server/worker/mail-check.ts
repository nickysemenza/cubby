import { systemActor } from "@cubby/schemas/context";
import * as Sentry from "@sentry/cloudflare";

import { resumeFundingPausedRuns } from "~/server/ai/funding-wait";
import type { Database } from "~/server/db/database";
import { launchMaintenanceRun } from "~/server/domains/maintenance/service/maintenance.service";
import {
  getCronGateStub,
  tickCronGate,
} from "~/server/machinery/cron-gate/client";
import type { CronGateJobKey } from "~/server/machinery/cron-gate/rpc";
import { enqueueBackgroundJob } from "~/server/worker/background-jobs";

type MailCheck =
  | { day: string; scheduledKey: string }
  | {
      day: string;
      claim?: unknown;
      admitted?: (tx: Database) => Promise<void>;
    };

/**
 * Direct daytime mail-check admission helper backed by `CronGateDO` +
 * `BACKGROUND_QUEUE` (ADR 0036).
 */
export async function startMailCheck(db: Database, check: MailCheck) {
  const scheduled = "scheduledKey" in check;
  const tickResult = await tickCronGate(getCronGateStub(), Date.now());
  const dueJobs: readonly CronGateJobKey[] =
    tickResult && tickResult.skipped === null
      ? tickResult.dueJobs
      : ["mailbox-discovery"];

  for (const jobKey of dueJobs) {
    await enqueueBackgroundJob({
      version: 4,
      kind: "scheduled_job",
      jobKey,
    });
  }

  if (!scheduled && check.admitted) {
    await check.admitted(db);
  }

  if (scheduled && dueJobs.length > 0) {
    await resumeFundingPausedRuns(db);
  }

  const maintenance =
    scheduled && dueJobs.includes("daily-maintenance")
      ? await Sentry.withMonitor(
          "daily-maintenance",
          () =>
            launchMaintenanceRun(db, systemActor(), {
              householdDate: check.day,
            }),
          {
            schedule: { type: "interval", value: 1, unit: "day" },
            checkinMargin: 25 * 60,
            maxRuntime: 30,
            failureIssueThreshold: 1,
            recoveryThreshold: 1,
          },
        )
      : null;

  return {
    started: dueJobs.length > 0,
    waitingForEarlierPass: maintenance?.waitingForEarlierPass,
  };
}
