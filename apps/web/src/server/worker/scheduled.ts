import { systemActor } from "@cubby/schemas/context";
import {
  windowOpenedAt,
  type WorkWindow,
} from "@cubby/schemas/kernel/work-windows";
import { retryWithBackoff } from "@cubby/shared/retry";
import { createLogger } from "@cubby/worker-tracing";
import * as Sentry from "@sentry/cloudflare";

import { TELEMETRY_SCHEMA_VERSION } from "~/lib/http-cache";
import { withCfEnv } from "~/server/cf-env";
import { db, withInvocationDb } from "~/server/db";
import { isMaintenanceMode } from "~/server/http/maintenance";
import { withInvocationTrace, withTrace } from "~/server/observability/tracing";
import { CRON_SCHEDULES } from "~/server/worker-identity";

import { forwardToPlaced } from "./placed";

const cronLog = createLogger("cron");

/** Waits between attempts to open a window occurrence, well inside its admission. */
const OPENING_RETRY_DELAYS_MS = [1_000, 5_000, 15_000];

/**
 * Open a work window: start its scheduled Passes once per occurrence, then
 * run the kernel and send one queue wake, which also recovers wakes lost
 * since the last window. A duplicate invocation of the occurrence only
 * drains; a retry after a failed opening starts everything afresh.
 */
async function openWorkWindow(
  env: Env,
  window: WorkWindow,
): Promise<{ failed: false } | { failed: true; error: unknown }> {
  try {
    await withInvocationDb(
      env.HYPERDRIVE_BACKGROUND.connectionString,
      async () => {
        const [
          { wakeKernel },
          { mailboxDiscoveryPass, purchaseDiscoveryPass },
          { ringDueDeviceWork },
          { retentionPass },
          { runsReconcilePass },
          { openWorkWindowOnce, runProductionKernel, startPass },
          { requestDerivedRebuild },
          { classifyWorkFailure },
        ] = await Promise.all([
          import("~/server/workflows/background-tasks/publish"),
          import("~/server/workflows/purchase-discovery-pass"),
          import("~/server/domains/image-processing/repo/image-processing-ring"),
          import("~/server/workflows/retention-pass"),
          import("~/server/workflows/runs/reconcile-pass"),
          import("~/server/kernel/api"),
          import("~/server/generic/derived/repo/rebuild"),
          import("~/server/kernel/failure"),
        ]);
        await withTrace(
          "cf.scheduled.job",
          async (span) => {
            const errors: unknown[] = [];
            // The opening is atomic, so a transient failure retries whole;
            // the cron itself is never redelivered.
            const opened = await retryWithBackoff(
              () =>
                openWorkWindowOnce(db, window.occurrence, async (tx) => {
                  for (const pass of [runsReconcilePass, retentionPass])
                    await startPass(tx, pass, { revive: true });
                  // New mail: the census, Email suggestions and Gmail mailbox
                  // planning. Spent discovery Passes resume through a member
                  // retry in Work.
                  if (window.opens.includes("mail.new"))
                    for (const pass of [
                      purchaseDiscoveryPass,
                      "email.purchase-discovery",
                      mailboxDiscoveryPass,
                    ])
                      await startPass(tx, pass);
                  await requestDerivedRebuild(tx, { force: false });
                }),
              {
                delayFor: (outcome, attempt) =>
                  outcome.ok ||
                  classifyWorkFailure(outcome.error).kind !== "transient"
                    ? null
                    : (OPENING_RETRY_DELAYS_MS[attempt] ?? null),
              },
            ).catch((error: unknown) => {
              errors.push(error);
              return false;
            });
            span.setAttribute("cubby.work_window.opened", opened);
            await ringDueDeviceWork(db).catch((error: unknown) =>
              errors.push(error),
            );
            await runProductionKernel(db, { budgetMs: 20_000 }).catch(
              (error: unknown) => errors.push(error),
            );
            await (
              await import("~/server/generic/push/repo/delivery")
            )
              .dispatchBackgroundAlerts(db)
              .catch((error: unknown) => errors.push(error));
            await wakeKernel({ source: "cron.window" }).catch(
              (error: unknown) => errors.push(error),
            );
            if (errors.length)
              throw new AggregateError(errors, "Work window opening failed");
          },
          {
            "cubby.scheduled.job": "work-window",
            "cubby.work_window.occurrence": window.occurrence,
          },
        );
      },
    );
    return { failed: false };
  } catch (error) {
    Sentry.captureException(error);
    return { failed: true, error };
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
        if (controller.cron !== CRON_SCHEDULES.hourly)
          throw new Error(`Unexpected cron trigger: ${controller.cron}`);
        // The hourly cron opens work windows (ADR 0030). Every other hour,
        // and an invocation arriving after its window stopped admitting
        // routine work, ends here without touching Postgres.
        const window = windowOpenedAt(new Date(controller.scheduledTime));
        if (!window || Date.now() >= window.admitUntil.getTime()) return;
        if (
          !placed &&
          (await forwardToPlaced(env, {
            event: "scheduled",
            cron: controller.cron,
            scheduledTime: controller.scheduledTime,
          }))
        )
          return;
        const backstop = await openWorkWindow(env, window);
        if (!window.opens.includes("maintenance.daily")) {
          if (backstop.failed) throw backstop.error;
          return;
        }
        await Sentry.withMonitor(
          "daily-maintenance",
          async () => {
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
                        { householdDate: window.householdDate },
                      );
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
                const failures = jobs.filter(
                  (job) => job.status === "rejected",
                );
                for (const job of failures) Sentry.captureException(job.reason);
                if (failures.length)
                  throw new AggregateError(
                    failures.map((job) => job.reason),
                    "Daily maintenance failed",
                  );
              },
            );
          },
          {
            schedule: {
              type: "crontab",
              value: "0 7 * * *",
            },
            checkinMargin: 10,
            maxRuntime: 30,
            timezone: "America/Los_Angeles",
            failureIssueThreshold: 1,
            recoveryThreshold: 1,
          },
        );
        if (backstop.failed) throw backstop.error;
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
