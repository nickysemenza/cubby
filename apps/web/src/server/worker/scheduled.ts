import { systemActor } from "@cubby/schemas/context";
import { createLogger } from "@cubby/worker-tracing";
import * as Sentry from "@sentry/cloudflare";

import {
  householdDateTime,
  householdLocalDate,
  quietHoursEnd,
} from "~/lib/household-date";
import { TELEMETRY_SCHEMA_VERSION } from "~/lib/http-cache";
import { withCfEnv } from "~/server/cf-env";
import { db, withInvocationDb } from "~/server/db";
import { isMaintenanceMode } from "~/server/http/maintenance";
import { withInvocationTrace, withTrace } from "~/server/observability/tracing";
import { CRON_SCHEDULES } from "~/server/worker-identity";

import { forwardToPlaced } from "./placed";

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
) {
  await runScheduledInvocation(controller, env, true);
  return new Response(null, { status: 204 });
}

async function runScheduledInvocation(
  controller: ScheduledController,
  env: Env,
  placed: boolean,
) {
  return withCfEnv(env, () =>
    withInvocationTrace(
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
        const day = householdLocalDate(now);
        if (
          quietHoursEnd(now) ||
          quietHoursEnd(tick) ||
          householdLocalDate(tick) !== day
        )
          return;
        const hour = tick >= householdDateTime(day, 19 * 60) ? 19 : 7;
        const key = day + (hour === 7 ? "/07" : "/19");
        const owner = env.DB_FRESHNESS.getByName("household", {
          locationHint: "wnam",
        });
        if (((await owner.lastMailCheck()) ?? "") >= key) return;
        if (
          !placed &&
          (await forwardToPlaced(env, {
            event: "scheduled",
            cron: controller.cron,
            scheduledTime: controller.scheduledTime,
          }))
        )
          return;
        await withInvocationDb(
          env.HYPERDRIVE_BACKGROUND.connectionString,
          async () => {
            const { startMailCheck } = await import("./mail-check");
            await startMailCheck(db, key);
          },
        );
        let waitingForEarlierPass = false;
        const daily = async () => {
          // The cron only launches the pass; its steps drain each backlog
          // page by page through the run.execute Pass, one active pass at a time.
          await withInvocationDb(
            env.HYPERDRIVE_BACKGROUND.connectionString,
            async () => {
              const [{ launchMaintenanceRun }, { recoverMissedWork }] =
                await Promise.all([
                  import("~/server/domains/maintenance/service/maintenance.service"),
                  import("~/server/workflows/catch-up"),
                ]);
              const jobs = await Promise.allSettled([
                withTrace(
                  "cf.scheduled.job",
                  async (span) => {
                    const launched = await launchMaintenanceRun(
                      db,
                      systemActor(),
                      { householdDate: day },
                    );
                    waitingForEarlierPass =
                      launched.waitingForEarlierPass === true;
                    span.setAttributes({
                      "cubby.maintenance.run": launched.runId,
                      "cubby.maintenance.existing": launched.existing,
                    });
                  },
                  { "cubby.scheduled.job": "maintenance-run" },
                ),
                withTrace("cf.scheduled.job", () => recoverMissedWork(db), {
                  "cubby.scheduled.job": "recover-missed-work",
                }),
              ]);
              const failures = jobs.filter((job) => job.status === "rejected");
              for (const job of failures) Sentry.captureException(job.reason);
              if (failures.length)
                throw new AggregateError(
                  failures.map((job) => job.reason),
                  "Daily maintenance failed",
                );
            },
          );
        };
        // Catch up a missed morning at the evening mail check.
        if (hour === 7 || !(await owner.lastMailCheck())?.startsWith(day))
          await Sentry.withMonitor("daily-maintenance", daily, {
            schedule: { type: "interval", value: 1, unit: "day" },
            checkinMargin: 25 * 60,
            maxRuntime: 30,
            failureIssueThreshold: 1,
            recoveryThreshold: 1,
          });
        if (!waitingForEarlierPass) await owner.acknowledgeMailCheck(key);
      },
      {
        "cubby.workload": placed ? "scheduled.placed" : "scheduled",
        "cloudflare.cron": controller.cron,
        "cloudflare.scheduled_time": controller.scheduledTime,
        "service.version": env.CF_VERSION_METADATA.id,
        "cubby.telemetry.schema_version": TELEMETRY_SCHEMA_VERSION,
      },
    ),
  );
}
