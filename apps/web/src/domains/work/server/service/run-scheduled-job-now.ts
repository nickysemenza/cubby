import type { ActorContext } from "@cubby/schemas/context";
import { z } from "zod";

import { launchMaintenanceRun } from "~/domains/maintenance/server/service/maintenance.service";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import { readScheduledJobs } from "~/domains/work/server/repo/scheduled-jobs";
import type { Database } from "~/server/db/database";
import type { CronGateJobKey } from "~/server/machinery/cron-gate/rpc";
import { LIVE_SCHEDULED_JOB_DESCRIPTORS } from "~/server/machinery/schedule-descriptors";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

const scheduledJobKey = z.enum(
  // SAFETY: every live descriptor key is a cron gate job key.
  LIVE_SCHEDULED_JOB_DESCRIPTORS.map((job) => job.key as CronGateJobKey),
);

type RunScheduledJobNowResult = {
  started: boolean;
  reason?: "enqueued" | "already_running" | "unknown_job";
};

/**
 * A member's Run now for one live scheduled job: enqueued at once, without
 * its daily stagger and past quiet hours, unless the job is already running.
 */
export async function runScheduledJobNow(
  db: Database,
  actor: ActorContext,
  jobKey: string,
): Promise<RunScheduledJobNowResult> {
  const descriptor = LIVE_SCHEDULED_JOB_DESCRIPTORS.find(
    (job) => job.key === jobKey,
  );
  const key = scheduledJobKey.safeParse(jobKey);
  if (!descriptor || !key.success)
    return { started: false, reason: "unknown_job" };
  const { jobs } = await readScheduledJobs(db);
  const current = jobs.find((job) => job.key === jobKey);
  if (current && !current.canRunNow)
    return { started: false, reason: "already_running" };
  // The nightly job admits one pass per household date, so a member's pass
  // starts here, where a redelivered message cannot start another.
  if (key.data === "daily-maintenance") {
    requireMemberControl(actor);
    if ((await launchMaintenanceRun(db, actor, "manual")).existing)
      return { started: false, reason: "already_running" };
  }
  const started = await enqueueBackgroundJob({
    version: BACKGROUND_JOB_MESSAGE_VERSION,
    kind: "scheduled_job",
    jobKey: key.data,
    manual: true,
  });
  return started ? { started: true, reason: "enqueued" } : { started: false };
}
