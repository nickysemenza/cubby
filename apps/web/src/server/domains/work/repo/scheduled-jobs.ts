import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { runPurpose } from "@cubby/schemas/run-fields";
import type {
  ScheduledJob,
  ScheduledJobOutcome,
  ScheduledJobs,
} from "@cubby/schemas/scheduled-jobs";
import {
  HOUSEHOLD_TIMEZONE,
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/shared/client-constants";
import { createLogger } from "@cubby/worker-tracing";
import { sql } from "drizzle-orm";

import {
  householdDateTime,
  householdLocalDate,
  nextMailCheck,
  quietHoursEnd,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { machineryErrorText } from "~/server/kernel/error-presentation";
import { isoText } from "~/server/kernel/sql-time";
import { passWork } from "~/server/kernel/work-state";
import { retryDoCall } from "~/server/lib/do-retry";
import { getHouseholdMachineryStub } from "~/server/machinery/client";
import type {
  ScheduledPassEntry,
  ScheduleStateSnapshot,
} from "~/server/machinery/household/rpc";
import {
  DAILY_MAINTENANCE_STAGGER_MINUTES,
  LIVE_SCHEDULED_JOB_DESCRIPTORS,
  STALE_RUN_CHECK_INTERVAL_MS,
  STATIC_EVENT_DRIVEN_JOB_DESCRIPTORS,
  type ScheduledJobDescriptor,
} from "~/server/machinery/schedule-descriptors";

const log = createLogger("scheduled-jobs");

const SCHEDULED_JOBS: readonly ScheduledJobDescriptor[] = [
  ...LIVE_SCHEDULED_JOB_DESCRIPTORS,
  ...STATIC_EVENT_DRIVEN_JOB_DESCRIPTORS,
];

type RecentRunRow = {
  purpose: string;
  shortcode: string;
  status: string;
  startedAt: string | null;
  endedAt: string | null;
  failureCode: string | null;
  dispatchError: string | null;
  durationMs: number | null;
};

const JOB_RUN_PURPOSES: Partial<Record<string, string>> = {
  "mailbox-discovery": runPurpose.enum.mail_discovery,
  "shop-sync": runPurpose.enum.shop_sync,
};

function summarizePassRuns(runs: readonly RecentRunRow[]) {
  const active = runs.filter((run) => run.failureCode !== "user_cancelled");
  const latest = active[0];
  if (!latest) return null;

  let consecutiveFailures = 0;
  for (const run of active) {
    if (run.status === "failed" || run.status === "dispatch_failed") {
      consecutiveFailures += 1;
    } else {
      break;
    }
  }

  const lastCompletedAt =
    active.find((run) => run.status === "completed")?.endedAt ?? null;

  if (consecutiveFailures > 0) {
    const rawError =
      machineryErrorText(latest.dispatchError ?? latest.failureCode) ??
      latest.status;
    const lastError =
      consecutiveFailures > 1
        ? `${consecutiveFailures} consecutive ${latest.purpose} runs failed (latest ${latest.shortcode}): ${rawError}`
        : `${latest.purpose} run ${latest.shortcode} failed: ${rawError}`;
    return {
      outcome: "failed" as const,
      consecutiveFailures,
      latestStartedAt: latest.startedAt,
      lastCompletedAt,
      waitCause: null,
      lastError,
    };
  }

  if (latest.status === "paused_auth") {
    const rawError =
      machineryErrorText(latest.dispatchError ?? latest.failureCode) ??
      "Authorization required";
    return {
      outcome: "failed" as const,
      consecutiveFailures: 1,
      latestStartedAt: latest.startedAt,
      lastCompletedAt,
      waitCause: latest.failureCode ?? latest.status,
      lastError: `${latest.purpose} run ${latest.shortcode} paused for auth: ${rawError}`,
    };
  }

  if (latest.status === "running") {
    return {
      outcome: "running" as const,
      consecutiveFailures: 0,
      latestStartedAt: latest.startedAt,
      lastCompletedAt,
      waitCause: null,
      lastError: null,
    };
  }

  if (latest.status === "paused" || latest.status === "needs_review") {
    return {
      outcome: "waiting" as const,
      consecutiveFailures: 0,
      latestStartedAt: latest.startedAt,
      lastCompletedAt,
      waitCause: latest.failureCode ?? latest.status,
      lastError: machineryErrorText(latest.dispatchError ?? latest.failureCode),
    };
  }

  return {
    outcome: "done" as const,
    consecutiveFailures: 0,
    latestStartedAt: latest.startedAt,
    lastCompletedAt,
    waitCause: null,
    lastError: null,
  };
}

const HOUR_MS = 60 * 60 * 1000;
const DO_TIMEOUT_MS = 2_500;

/** The next hourly cron tick the worker acts on: quiet hours return early. */
function nextHourlyTick(now: Date): Date {
  const hour = new Date((Math.floor(now.getTime() / HOUR_MS) + 1) * HOUR_MS);
  return quietHoursEnd(hour) ?? hour;
}

async function readMachinerySchedule(): Promise<{
  passes: ScheduledPassEntry[];
  schedule: ScheduleStateSnapshot | null;
  available: boolean;
}> {
  const stub = getHouseholdMachineryStub();
  if (!stub) return { passes: [], schedule: null, available: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), DO_TIMEOUT_MS);
    });
    const result = await Promise.race([
      Promise.all([
        retryDoCall<ScheduledPassEntry[]>(() => stub.listScheduledPasses(), {
          maxAttempts: 2,
        }),
        retryDoCall<ScheduleStateSnapshot>(() => stub.scheduleState(), {
          maxAttempts: 2,
        }),
      ]),
      timeout,
    ]);
    if (!result) {
      log.warn("household machinery schedule read timed out");
      return { passes: [], schedule: null, available: false };
    }
    const [passes, schedule] = result;
    return { passes, schedule, available: true };
  } catch (error) {
    log.warn("household machinery schedule read failed", { error });
    return { passes: [], schedule: null, available: false };
  } finally {
    clearTimeout(timer);
  }
}

const runOutcome = (status: string): ScheduledJobOutcome => {
  if (status === "completed") return "done";
  if (status === "running") return "running";
  if (status === "failed" || status === "dispatch_failed") return "failed";
  return "waiting";
};

function scheduledPassOutcome(
  pass: ScheduledPassEntry,
  nowMs: number,
): ScheduledJobOutcome {
  if (pass.state === "running" && passWork.leased(pass, nowMs)) {
    return "running";
  }
  if (pass.state === "idle") {
    return pass.lastDoneAt ? "done" : "never";
  }
  if (
    pass.state === "failed" ||
    passWork.exhausted(pass) ||
    pass.lastError !== null
  ) {
    return "failed";
  }
  return "waiting";
}

function projectScheduledPass(
  pass: ScheduledPassEntry,
  nowMs: number,
): Pick<
  ScheduledJob,
  | "outcome"
  | "lastStartedAt"
  | "lastDoneAt"
  | "lastDurationMs"
  | "durationHistoryMs"
  | "availableAt"
  | "waitCause"
  | "attempts"
  | "lastError"
> {
  const samples = pass.durationHistory.slice(-10);
  const last = samples.at(-1);
  const open = pass.state !== "idle";
  return {
    outcome: scheduledPassOutcome(pass, nowMs),
    lastStartedAt:
      pass.lastStartedAt ??
      pass.admittedAt ??
      (last ? new Date(Date.parse(last.at) - last.ms).toISOString() : null),
    lastDoneAt: pass.lastDoneAt,
    lastDurationMs: last ? Math.max(0, last.ms) : null,
    durationHistoryMs: samples.map((sample) => Math.max(0, sample.ms)),
    availableAt: open ? pass.nextDueAt : null,
    waitCause: open ? pass.waitCause : null,
    attempts: pass.attempts,
    lastError: machineryErrorText(pass.lastError),
  };
}

export async function readScheduledJobs(db: Database): Promise<ScheduledJobs> {
  const now = new Date();
  const nowMs = now.getTime();
  const day = householdLocalDate(now);
  const [machinery, recentRunsResult] = await Promise.all([
    readMachinerySchedule(),
    repositoryQueries(db).execute<RecentRunRow>(sql`
      WITH ranked AS (
        SELECT purpose, shortcode, status,
          ${isoText(sql`"startedAt"`)} AS "startedAt", ${isoText(sql`"endedAt"`)} AS "endedAt",
          "failureCode", "dispatchError",
          CASE WHEN "endedAt" IS NOT NULL
            THEN greatest(0, extract(epoch FROM "endedAt" - "startedAt") * 1000)::float8 END AS "durationMs",
          row_number() OVER (PARTITION BY purpose ORDER BY "createdAt" DESC, id DESC) AS rn
        FROM "Run" run
        WHERE purpose IN (${runPurpose.enum.maintenance}, ${runPurpose.enum.mail_discovery}, ${runPurpose.enum.shop_sync})
          AND ${notDeleted("run")}
      )
      SELECT purpose, shortcode, status, "startedAt", "endedAt", "failureCode", "dispatchError", "durationMs"
      FROM ranked
      WHERE rn <= 20
      ORDER BY purpose, rn`),
  ]);

  const passes = new Map(
    machinery.passes.map((pass) => [`${pass.name}\u0000${pass.key}`, pass]),
  );
  const runsByPurpose = new Map<string, RecentRunRow[]>();
  for (const row of recentRunsResult.rows) {
    const list = runsByPurpose.get(row.purpose) ?? [];
    list.push(row);
    runsByPurpose.set(row.purpose, list);
  }
  const maintenanceRuns = (
    runsByPurpose.get(runPurpose.enum.maintenance) ?? []
  ).slice(0, 10);
  const latestRun = maintenanceRuns[0];
  const lastMailCheck = machinery.schedule?.lastMailCheckSlot ?? null;
  const upkeepAdmitted = (machinery.schedule?.lastUpkeepDay ?? "") >= day;

  const quietEnd = quietHoursEnd(now);
  const nextTickAt = nextMailCheck(now);
  const nextUpkeepAt = upkeepAdmitted
    ? householdDateTime(shiftPlainDate(day, 1), QUIET_HOURS_END * 60)
    : nextHourlyTick(now);
  const nextMaintenanceAt = new Date(
    nextUpkeepAt.getTime() + DAILY_MAINTENANCE_STAGGER_MINUTES * 60_000,
  );

  const nextWatchdogAt = (() => {
    const lastCheckedMs = machinery.schedule?.lastStaleRunCheckAt
      ? Date.parse(machinery.schedule.lastStaleRunCheckAt)
      : null;
    const candidate = new Date(
      lastCheckedMs !== null && Number.isFinite(lastCheckedMs)
        ? Math.max(nowMs, lastCheckedMs + STALE_RUN_CHECK_INTERVAL_MS)
        : nowMs + STALE_RUN_CHECK_INTERVAL_MS,
    );
    return quietHoursEnd(candidate) ?? candidate;
  })();

  const nextRunAt = (job: ScheduledJobDescriptor): string | null => {
    if (job.cadence === "event_driven") return null;
    if (job.key === "stall-watchdog") return nextWatchdogAt.toISOString();
    if (job.key === "daily-maintenance") return nextMaintenanceAt.toISOString();
    if (job.cadence === "hourly") return nextHourlyTick(now).toISOString();
    return (
      job.cadence === "daily_upkeep" ? nextUpkeepAt : nextTickAt
    ).toISOString();
  };

  const jobs = SCHEDULED_JOBS.map(
    (job: ScheduledJobDescriptor): ScheduledJob => {
      const base = {
        key: job.key,
        label: job.label,
        description: job.description,
        cadence: job.cadence,
        carrier: job.carrier,
        schedule: job.schedule,
        quietHoursGated: job.quietHoursGated,
        passName: job.passName,
        nextRunAt: nextRunAt(job),
      };
      const empty = {
        lastStartedAt: null,
        lastDoneAt: null,
        lastDurationMs: null,
        durationHistoryMs: [],
        availableAt: null,
        waitCause: null,
        attempts: null,
        lastError: null,
      };
      if (job.key === "stall-watchdog") {
        const checkedAt = machinery.schedule?.lastStaleRunCheckAt ?? null;
        return {
          ...base,
          ...empty,
          outcome: checkedAt
            ? "done"
            : machinery.available
              ? "never"
              : "unobserved",
          lastStartedAt: checkedAt,
          lastDoneAt: checkedAt,
        };
      }
      if (job.carrier === "run") {
        const triggerPass = job.passName
          ? passes.get(`${job.passName}\u0000${job.passKey ?? "default"}`)
          : undefined;
        if (!latestRun) {
          return triggerPass
            ? { ...base, ...projectScheduledPass(triggerPass, nowMs) }
            : { ...base, ...empty, outcome: "never" };
        }
        const outcome = runOutcome(latestRun.status);
        const durations = maintenanceRuns
          .filter(
            (run) => run.status === "completed" && run.durationMs !== null,
          )
          .map((run) => run.durationMs ?? 0)
          .reverse();
        const triggerFailed =
          triggerPass?.state === "failed" &&
          triggerPass.lastError !== null &&
          (!latestRun.startedAt ||
            Date.parse(triggerPass.updatedAt) >
              Date.parse(latestRun.startedAt));
        return {
          ...base,
          ...empty,
          outcome: triggerFailed ? "failed" : outcome,
          lastStartedAt: latestRun.startedAt,
          lastDoneAt:
            maintenanceRuns.find((run) => run.status === "completed")
              ?.endedAt ?? null,
          lastDurationMs: durations.at(-1) ?? null,
          durationHistoryMs: durations,
          waitCause:
            !triggerFailed && outcome === "waiting" ? latestRun.status : null,
          attempts: triggerFailed ? triggerPass.attempts : null,
          lastError: triggerFailed
            ? machineryErrorText(triggerPass.lastError)
            : outcome === "failed"
              ? machineryErrorText(
                  latestRun.failureCode ?? latestRun.dispatchError,
                )
              : null,
        };
      }
      if (job.carrier !== "pass" || !job.passName)
        return { ...base, ...empty, outcome: "unobserved" };
      const pass = passes.get(
        `${job.passName}\u0000${job.passKey ?? "default"}`,
      );
      const runPurposeKey = JOB_RUN_PURPOSES[job.key];
      const runSummary = runPurposeKey
        ? summarizePassRuns(runsByPurpose.get(runPurposeKey) ?? [])
        : null;
      if (!pass && !runSummary) return { ...base, ...empty, outcome: "never" };
      const projected = pass
        ? projectScheduledPass(pass, nowMs)
        : { ...empty, outcome: "never" as const };
      if (!runSummary || projected.outcome === "failed") {
        return { ...base, ...projected };
      }
      if (runSummary.outcome === "failed") {
        return {
          ...base,
          ...projected,
          outcome: "failed",
          lastStartedAt: projected.lastStartedAt ?? runSummary.latestStartedAt,
          waitCause: runSummary.waitCause ?? projected.waitCause,
          attempts: Math.max(
            projected.attempts ?? 0,
            runSummary.consecutiveFailures,
          ),
          lastError: runSummary.lastError,
        };
      }
      if (projected.outcome !== "running" && runSummary.outcome === "running") {
        return {
          ...base,
          ...projected,
          outcome: "running",
          lastStartedAt: runSummary.latestStartedAt ?? projected.lastStartedAt,
        };
      }
      if (
        (projected.outcome === "done" || projected.outcome === "never") &&
        runSummary.outcome === "waiting"
      ) {
        return {
          ...base,
          ...projected,
          outcome: "waiting",
          lastStartedAt: projected.lastStartedAt ?? runSummary.latestStartedAt,
          waitCause: runSummary.waitCause,
          lastError: runSummary.lastError ?? projected.lastError,
        };
      }
      return { ...base, ...projected };
    },
  );

  return {
    observedAt: now.toISOString(),
    timeZone: HOUSEHOLD_TIMEZONE,
    quietHours: {
      startHour: QUIET_HOURS_START,
      endHour: QUIET_HOURS_END,
      active: quietEnd !== null,
      endsAt: quietEnd?.toISOString() ?? null,
    },
    lastMailCheck,
    nextTickAt: nextTickAt.toISOString(),
    maintenance: latestRun
      ? {
          runId: parseShortcodeFor("run", latestRun.shortcode),
          status: latestRun.status,
          startedAt: latestRun.startedAt,
          completedAt: latestRun.endedAt,
        }
      : null,
    jobs,
  };
}
