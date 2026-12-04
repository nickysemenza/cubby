import { createLogger } from "@cubby/worker-tracing";

import {
  householdDateTime,
  householdLocalDate,
  quietHoursEnd,
} from "~/lib/household-date";
import { TELEMETRY_SCHEMA_VERSION } from "~/lib/http-cache";
import { withCfEnv } from "~/server/cf-env";
import { db, withInvocationDb } from "~/server/db";
import { isMaintenanceMode } from "~/server/http/maintenance";
import { withInvocationTrace } from "~/server/observability/tracing";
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
        const { waitingForEarlierPass } = await withInvocationDb(
          env.HYPERDRIVE_BACKGROUND.connectionString,
          async () => {
            const { startMailCheck } = await import("./mail-check");
            return startMailCheck(db, { day, scheduledKey: key });
          },
        );
        if (!waitingForEarlierPass) await owner.acknowledgeMailCheck(key);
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
