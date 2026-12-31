import type { ActorContext } from "@cubby/schemas/context";

import { launchMaintenanceRun } from "~/domains/maintenance/server/service/maintenance.service";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import {
  readScheduledJobs,
  refreshScheduledJobsSnapshot,
} from "~/domains/work/server/repo/scheduled-jobs";
import { liveScheduledJobDescriptor } from "~/lib/schedule-descriptors";
import type { Database } from "~/server/db/database";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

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
  const descriptor = liveScheduledJobDescriptor(jobKey);
  if (!descriptor) return { started: false, reason: "unknown_job" };
  const { jobs } = await readScheduledJobs(db);
  const current = jobs.find((job) => job.key === descriptor.key);
  if (current && !current.canRunNow)
    return { started: false, reason: "already_running" };
  // The nightly job admits one pass per household date, so a member's pass
  // starts here, where a redelivered message cannot start another.
  if (descriptor.key === "daily-maintenance") {
    requireMemberControl(actor);
    if ((await launchMaintenanceRun(db, actor, "manual")).existing)
      return { started: false, reason: "already_running" };
  }
  const started = await enqueueBackgroundJob({
    version: BACKGROUND_JOB_MESSAGE_VERSION,
    kind: "scheduled_job",
    jobKey: descriptor.key,
    manual: true,
  });
  if (started) {
    await refreshScheduledJobsSnapshot(db).catch(() => undefined);
    return { started: true, reason: "enqueued" };
  }
  return { started: false };
}
