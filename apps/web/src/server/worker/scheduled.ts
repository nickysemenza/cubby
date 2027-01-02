import { QUIET_HOURS_END } from "@cubby/schemas/values/client-constants";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import * as Sentry from "@sentry/cloudflare";

import {
  householdDateTime,
  householdLocalDate,
  quietHoursEnd,
} from "~/lib/household-date";
import { liveScheduledJobDescriptor } from "~/lib/schedule-descriptors";
import { refreshAiModelPricingSnapshot } from "~/server/ai/pricing";
import { withCfEnv } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { isMaintenanceMode } from "~/server/http/maintenance";
import { retryDoCall } from "~/server/lib/do-retry";
import type { CronGateTickResult } from "~/server/machinery/cron-gate/rpc";
import { withWorkerInvocation } from "~/server/observability/isolate-activity";
import { createLogger, withLogContext } from "~/server/observability/log";
import { CRON_SCHEDULES } from "~/server/worker-identity";
import {
  enqueueBackgroundJob,
  enqueuePurchaseDiscovery,
} from "~/server/worker/background-jobs";

import { TELEMETRY_SCHEMA_VERSION } from "./response-headers";
import { resolveWorkerName } from "./worker-name";

const cronLog = createLogger("cron");

type ScheduledController = { scheduledTime: number; cron: string };

type FundingDiscoveryServices = {
  db: Database;
  withInvocationDb(
    connectionString: string,
    work: () => Promise<number>,
  ): Promise<number>;
  retryReleasedFundingDiscovery(db: Database): Promise<number>;
  retryPendingTargetedRepairWake?(db: Database): Promise<boolean>;
};

type ScheduledServices = {
  loadFundingDiscovery(): Promise<FundingDiscoveryServices>;
  refreshPricing(): Promise<unknown>;
};

const scheduledServices: ScheduledServices = {
  async loadFundingDiscovery() {
    const { db, withInvocationDb } = await import("~/server/db");
    const { retryReleasedFundingDiscovery } =
      await import("~/domains/run/server/repo/execution-context");
    const { retryPendingTargetedRepairWake } =
      await import("~/server/workflows/targeted-repair");
    return {
      db,
      withInvocationDb,
      retryReleasedFundingDiscovery,
      retryPendingTargetedRepairWake,
    };
  },
  refreshPricing: refreshAiModelPricingSnapshot,
};

export async function handleScheduledInvocation(
  controller: ScheduledController,
  env: Env,
) {
  return runScheduledInvocation(controller, env);
}

export async function runScheduledInvocation(
  controller: ScheduledController,
  env: Env,
  services: ScheduledServices = scheduledServices,
) {
  const workload = "scheduled";
  const workerName = resolveWorkerName(env);
  Sentry.setTags({
    worker: workerName,
    workload,
    cron: controller.cron,
  });
  return withLogContext(
    {
      worker: workerName,
      workload,
      cron: controller.cron,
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
            // Gate hourly funding-discovery retries and pricing refreshes to
            // once per daytime hour even though the cron fires every 15 minutes.
            const hourlyDue = tickResult.hourlyDue ?? tick.getUTCMinutes() < 15;
            const connectionString =
              env.HYPERDRIVE_BACKGROUND?.connectionString;
            if (hourlyDue && connectionString) {
              try {
                const {
                  db,
                  withInvocationDb,
                  retryReleasedFundingDiscovery,
                  retryPendingTargetedRepairWake,
                } = await services.loadFundingDiscovery();
                await withInvocationDb(connectionString, async () => {
                  const count = await retryReleasedFundingDiscovery(db);
                  if (retryPendingTargetedRepairWake) {
                    await retryPendingTargetedRepairWake(db);
                  }
                  return count;
                });
              } catch (error) {
                cronLog.warn("funding discovery retry failed", {
                  error: getErrorMessage(error),
                });
              }
            }
            // Daily admissions land at the first daytime tick; each job's
            // stagger spreads that burst out.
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
                      at: householdDateTime(
                        day,
                        QUIET_HOURS_END * 60,
                      ).getTime(),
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
            // band on the hourly daytime cadence so cold isolates read from
            // caches.default / CronGateDO instead of downloading 7 MB.
            if (hourlyDue) {
              await services.refreshPricing().catch((error) => {
                cronLog.warn("ai model pricing refresh failed", {
                  error: getErrorMessage(error),
                });
              });
            }
          },
          {
            "cubby.worker": workerName,
            "cubby.workload": workload,
            "cloudflare.cron": controller.cron,
            "cloudflare.scheduled_time": controller.scheduledTime,
            "service.version": env.CF_VERSION_METADATA.id,
            "cubby.telemetry.schema_version": TELEMETRY_SCHEMA_VERSION,
          },
        ),
      ),
  );
}
