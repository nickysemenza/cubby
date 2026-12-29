import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import * as Sentry from "@sentry/cloudflare";

import {
  householdDateTime,
  householdLocalDate,
  quietHoursEnd,
} from "~/lib/household-date";
import { refreshAiModelPricingSnapshot } from "~/server/ai/pricing";
import { withCfEnv } from "~/server/cf-env";
import { isMaintenanceMode } from "~/server/http/maintenance";
import { retryDoCall } from "~/server/lib/do-retry";
import type { CronGateTickResult } from "~/server/machinery/cron-gate/rpc";
import { liveScheduledJobDescriptor } from "~/server/machinery/schedule-descriptors";
import { withWorkerInvocation } from "~/server/observability/isolate-activity";
import { createLogger, withLogContext } from "~/server/observability/log";
import { CRON_SCHEDULES } from "~/server/worker-identity";
import {
  enqueueBackgroundJob,
  enqueuePurchaseDiscovery,
} from "~/server/worker/background-jobs";

import { TELEMETRY_SCHEMA_VERSION } from "./response-headers";

const cronLog = createLogger("cron");

type ScheduledController = { scheduledTime: number; cron: string };

export async function handleScheduledInvocation(
  controller: ScheduledController,
  env: Env,
) {
  return runScheduledInvocation(controller, env, false);
}

/** The placed side of a forwarded tick; a failure answers 500 to the caller. */
export async function runPlacedScheduled(
  controller: ScheduledController,
  env: Env,
  forwardId?: string,
) {
  await runScheduledInvocation(controller, env, true, forwardId);
  return new Response(null, { status: 204 });
}

async function runScheduledInvocation(
  controller: ScheduledController,
  env: Env,
  placed: boolean,
  forwardId?: string,
) {
  const workload = placed ? "scheduled.placed" : "scheduled";
  Sentry.setTags({
    workload,
    cron: controller.cron,
    ...(forwardId ? { forward_id: forwardId } : {}),
  });
  return withLogContext(
    {
      workload,
      cron: controller.cron,
      ...(forwardId ? { forwardId } : {}),
    },
    () =>
      withCfEnv(env, () =>
        withWorkerInvocation(
          "cf.scheduled",
          async () => {
            if (isMaintenanceMode(env)) {
              cronLog.warn("skipped: maintenance mode");
              return;
            }
            if (controller.cron !== CRON_SCHEDULES.mailCheck)
              throw new Error(`Unexpected cron trigger: ${controller.cron}`);
            const now = new Date();
            const tick = new Date(controller.scheduledTime);
            const day = householdLocalDate(tick);
            if (
              quietHoursEnd(now) ||
              quietHoursEnd(tick) ||
              day !== householdLocalDate(now)
            )
              return;
            const cronGate = env.CRON_GATE.getByName("household", {
              locationHint: "wnam",
            });
            const tickResult = await retryDoCall<CronGateTickResult>(
              () => cronGate.tick(controller.scheduledTime),
              { maxAttempts: 2 },
            );
            if (tickResult.skipped === "quiet_hours") return;
            // Daily admissions land at the first daytime tick; each job's
            // stagger spreads the 07:00 PT burst across the following 45 minutes.
            for (const jobKey of tickResult.dueJobs) {
              const staggerMinutes =
                liveScheduledJobDescriptor(jobKey)?.staggerMinutes ?? 0;
              const delaySeconds = staggerMinutes * 60;
              if (jobKey === "purchase-discovery")
                await enqueueBackgroundJob(
                  {
                    version: 4,
                    kind: "scheduled_job",
                    jobKey,
                    cursor: {
                      wake: "sweep",
                      at: householdDateTime(day, 7 * 60).getTime(),
                    },
                  },
                  { delaySeconds },
                );
              else
                await enqueueBackgroundJob(
                  { version: 4, kind: "scheduled_job", jobKey },
                  { delaySeconds },
                );
            }
            // The wake takes over what the lost walk owed, mail or full.
            if (tickResult.lostDiscovery)
              await enqueuePurchaseDiscovery("mail");
            // Refresh the projected <5 KB models.dev pricing snapshot out of
            // band on the hourly daytime cron so cold isolates read from
            // caches.default / CronGateDO instead of downloading 7 MB.
            await refreshAiModelPricingSnapshot().catch((error) => {
              cronLog.warn("ai model pricing refresh failed", {
                error: getErrorMessage(error),
              });
            });
          },
          {
            "cubby.workload": placed ? "scheduled.placed" : "scheduled",
            ...(forwardId ? { "cubby.forward.id": forwardId } : {}),
            "cloudflare.cron": controller.cron,
            "cloudflare.scheduled_time": controller.scheduledTime,
            "service.version": env.CF_VERSION_METADATA.id,
            "cubby.telemetry.schema_version": TELEMETRY_SCHEMA_VERSION,
          },
        ),
      ),
  );
}
