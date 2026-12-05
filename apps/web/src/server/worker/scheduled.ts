import { getErrorMessage } from "@cubby/shared";
import { createLogger } from "@cubby/worker-tracing";

import {
  householdDateTime,
  householdLocalDate,
  quietHoursEnd,
} from "~/lib/household-date";
import { TELEMETRY_SCHEMA_VERSION } from "~/lib/http-cache";
import { withCfEnv } from "~/server/cf-env";
import { db, withInvocationDb, type Database } from "~/server/db";
import { isMaintenanceMode } from "~/server/http/maintenance";
import { withInvocationTrace } from "~/server/observability/tracing";
import { CRON_SCHEDULES } from "~/server/worker-identity";
import { withCronWakes } from "~/server/workflows/background-tasks/publish";

import { withInvocationDbOperationMetric } from "./db-operation-metric";
import { forwardToPlaced } from "./placed";

const cronLog = createLogger("cron");

/** Abandoned dynamic OAuth registrations older than this are pruned on the mail-check tick. */
const ORPHANED_OAUTH_CLIENT_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Best-effort sweep of self-registered OAuth clients that never reached
 * consent; a failure is logged and never fails the mail check.
 */
async function pruneAbandonedOAuthClients(database: Database) {
  try {
    const { pruneOrphanedOAuthClients } =
      await import("~/server/http/oauth/oauth-consent");
    const { deleted } = await pruneOrphanedOAuthClients(database, {
      createdBefore: new Date(Date.now() - ORPHANED_OAUTH_CLIENT_MIN_AGE_MS),
    });
    if (deleted.length > 0)
      cronLog.info("pruned abandoned OAuth client registrations", {
        count: deleted.length,
      });
  } catch (error) {
    cronLog.warn("abandoned OAuth client prune failed", {
      error: getErrorMessage(error),
    });
  }
}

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
        const mailDue = ((await owner.lastMailCheck()) ?? "") < key;
        if (
          !placed &&
          (await forwardToPlaced(env, {
            event: "scheduled",
            cron: controller.cron,
            scheduledTime: controller.scheduledTime,
          }))
        )
          return;
        const { waitingForEarlierPass } = await withInvocationDbOperationMetric(
          env,
          {
            route: `scheduled:${controller.cron}`,
            workload: placed ? "scheduled.placed" : "scheduled",
            routine: true,
          },
          () =>
            withInvocationDb(
              env.HYPERDRIVE_BACKGROUND.connectionString,
              async () => {
                const { nudgeStalledRuns } =
                  await import("~/server/domains/run/repo/stall-watchdog");
                await nudgeStalledRuns(db, now);
                if (!mailDue) return { waitingForEarlierPass: false };
                const { startMailCheck } = await import("./mail-check");
                const started = await withCronWakes(() =>
                  startMailCheck(db, {
                    day,
                    scheduledKey: key,
                  }),
                );
                await pruneAbandonedOAuthClients(db);
                return started;
              },
            ),
        );
        if (mailDue && !waitingForEarlierPass)
          await owner.acknowledgeMailCheck(key);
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
  );
}
