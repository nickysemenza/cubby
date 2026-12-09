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
import { scrubErrorMessage } from "@cubby/worker-tracing/scrub-error-message";
import { sql, type SQL } from "drizzle-orm";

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
import {
  getCronGateStub,
  readCronGateStatus,
} from "~/server/machinery/cron-gate/client";
import type {
  CronGateJobRecord,
  CronGateStatus,
} from "~/server/machinery/cron-gate/rpc";
import {
  DAILY_MAINTENANCE_STAGGER_MINUTES,
  LIVE_SCHEDULED_JOB_DESCRIPTORS,
  STATIC_EVENT_DRIVEN_JOB_DESCRIPTORS,
  type ScheduledJobDescriptor,
} from "~/server/machinery/schedule-descriptors";

const log = createLogger("scheduled-jobs");

const SCHEDULED_JOBS: readonly ScheduledJobDescriptor[] = [
  ...LIVE_SCHEDULED_JOB_DESCRIPTORS,
  ...STATIC_EVENT_DRIVEN_JOB_DESCRIPTORS,
];

const ERROR_TEXT_MAX_CHARS = 16 * 1024;

/** A `timestamp` as ISO text with `Z`; raw driver strings carry no zone. */
const isoText = (expression: SQL): SQL =>
  sql`to_char(${expression}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** Credentials are scrubbed before the diagnostic length cap. */
const errorText = (raw: string | null | undefined) =>
  raw ? scrubErrorMessage(raw).slice(0, ERROR_TEXT_MAX_CHARS) : null;

const msIso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

type RecentRunRow = {
  purpose: string;
  shortcode: string;
  status: string;
  startedAt: string | null;
  endedAt: string | null;
  failureCode: string | null;
  dispatchError: string | null;
  waitingUntil: string | null;
  durationMs: number | null;
};

const JOB_RUN_PURPOSES: Partial<Record<string, string>> = {
  "mailbox-discovery": runPurpose.enum.mail_discovery,
  "shop-sync": runPurpose.enum.shop_sync,
};

function summarizeJobRuns(runs: readonly RecentRunRow[]) {
  const active = runs.filter((run) => run.failureCode !== "user_cancelled");
  const latest = active[0];
  if (!latest) return null;

  let consecutiveFailures = 0;
  for (const run of active) {
    if (run.status !== "failed" && run.status !== "dispatch_failed") break;
    consecutiveFailures += 1;
  }
  const base: {
    latestStartedAt: string | null;
    waitCause: string | null;
    availableAt: string | null;
  } = {
    latestStartedAt: latest.startedAt,
    waitCause: null,
    availableAt: null,
  };
  const rawError = errorText(latest.dispatchError ?? latest.failureCode);

  if (consecutiveFailures > 0) {
    const detail = rawError ?? latest.status;
    return {
      ...base,
      outcome: "failed" as const,
      consecutiveFailures,
      lastError:
        consecutiveFailures > 1
          ? `${consecutiveFailures} consecutive ${latest.purpose} runs failed (latest ${latest.shortcode}): ${detail}`
          : `${latest.purpose} run ${latest.shortcode} failed: ${detail}`,
    };
  }
  if (latest.status === "paused_auth") {
    return {
      ...base,
      outcome: "failed" as const,
      consecutiveFailures: 1,
      waitCause: latest.failureCode ?? latest.status,
      lastError: `${latest.purpose} run ${latest.shortcode} paused for auth: ${rawError ?? "Authorization required"}`,
    };
  }
  if (latest.status === "running") {
    if (latest.failureCode === "rate_limited") {
      return {
        ...base,
        outcome: "waiting" as const,
        consecutiveFailures: 0,
        waitCause: "rate_limited",
        availableAt: latest.waitingUntil,
        lastError: null,
      };
    }
    return {
      ...base,
      outcome: "running" as const,
      consecutiveFailures: 0,
      lastError: null,
    };
  }
  if (latest.status === "paused" || latest.status === "needs_review") {
    return {
      ...base,
      outcome: "waiting" as const,
      consecutiveFailures: 0,
      waitCause: latest.failureCode ?? latest.status,
      lastError: rawError,
    };
  }
  return {
    ...base,
    outcome: "done" as const,
    consecutiveFailures: 0,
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

async function readCronGate(): Promise<CronGateStatus | null> {
  const stub = getCronGateStub();
  if (!stub) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), DO_TIMEOUT_MS);
    });
    const status = await Promise.race([readCronGateStatus(stub), timeout]);
    if (!status) log.warn("cron gate status read timed out");
    return status;
  } catch (error) {
    log.warn("cron gate status read failed", { error });
    return null;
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

type JobProjection = Pick<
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
>;

const EMPTY: Omit<JobProjection, "outcome"> = {
  lastStartedAt: null,
  lastDoneAt: null,
  lastDurationMs: null,
  durationHistoryMs: [],
  availableAt: null,
  waitCause: null,
  attempts: null,
  lastError: null,
};

function projectCronJob(record: CronGateJobRecord): JobProjection {
  const { lastStartedAtMs: started, lastFinishedAtMs: finished } = record;
  const durationMs =
    started !== null && finished !== null && finished >= started
      ? finished - started
      : null;
  const outcome: ScheduledJobOutcome =
    record.lastStatus === "running"
      ? "running"
      : record.lastStatus === "error"
        ? "failed"
        : record.lastStatus === "ok"
          ? "done"
          : "never";
  return {
    ...EMPTY,
    outcome,
    lastStartedAt: msIso(started),
    lastDoneAt: record.lastStatus === "ok" ? msIso(finished) : null,
    lastDurationMs: durationMs,
    durationHistoryMs: durationMs === null ? [] : [durationMs],
    lastError: errorText(record.lastError),
  };
}

export async function readScheduledJobs(db: Database): Promise<ScheduledJobs> {
  const now = new Date();
  const day = householdLocalDate(now);
  const [gate, recentRunsResult] = await Promise.all([
    readCronGate(),
    repositoryQueries(db).execute<RecentRunRow>(sql`
      WITH ranked AS (
        SELECT purpose, shortcode, status,
          ${isoText(sql`"startedAt"`)} AS "startedAt", ${isoText(sql`"endedAt"`)} AS "endedAt",
          "failureCode", "dispatchError", progress->>'waitingUntil' AS "waitingUntil",
          CASE WHEN "endedAt" IS NOT NULL
            THEN greatest(0, extract(epoch FROM "endedAt" - "startedAt") * 1000)::float8 END AS "durationMs",
          row_number() OVER (PARTITION BY purpose ORDER BY "createdAt" DESC, id DESC) AS rn
        FROM "Run" run
        WHERE purpose IN (${runPurpose.enum.maintenance}, ${runPurpose.enum.mail_discovery}, ${runPurpose.enum.shop_sync})
          AND ${notDeleted("run")}
          AND run."retiredAt" IS NULL
      )
      SELECT purpose, shortcode, status, "startedAt", "endedAt", "failureCode", "dispatchError", "waitingUntil", "durationMs"
      FROM ranked
      WHERE rn <= 20
      ORDER BY purpose, rn`),
  ]);

  const cronJobs = new Map<string, CronGateJobRecord>(
    (gate?.jobs ?? []).map((job) => [job.jobKey, job]),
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
  const lastMailCheck = cronJobs.get("mailbox-discovery")?.lastSlot ?? null;
  const upkeepAdmitted =
    (cronJobs.get("daily-maintenance")?.lastSlot ?? "") >= day;

  const quietEnd = quietHoursEnd(now);
  const nextTickAt = nextMailCheck(now);
  const nextUpkeepAt = upkeepAdmitted
    ? householdDateTime(shiftPlainDate(day, 1), QUIET_HOURS_END * 60)
    : nextHourlyTick(now);
  const nextMaintenanceAt = new Date(
    nextUpkeepAt.getTime() + DAILY_MAINTENANCE_STAGGER_MINUTES * 60_000,
  );
  const nextRunAt = (job: ScheduledJobDescriptor): string | null => {
    if (job.cadence === "event_driven") return null;
    if (job.key === "daily-maintenance") return nextMaintenanceAt.toISOString();
    if (job.cadence === "hourly") return nextHourlyTick(now).toISOString();
    return (
      job.cadence === "daily_upkeep" ? nextUpkeepAt : nextTickAt
    ).toISOString();
  };

  const projectJob = (job: ScheduledJobDescriptor): JobProjection => {
    const record = cronJobs.get(job.key);
    if (job.carrier === "run") {
      if (!latestRun) {
        return record ? projectCronJob(record) : { ...EMPTY, outcome: "never" };
      }
      const outcome = runOutcome(latestRun.status);
      const durations = maintenanceRuns
        .filter((run) => run.status === "completed" && run.durationMs !== null)
        .map((run) => run.durationMs ?? 0)
        .reverse();
      const triggerFailed =
        record?.lastStatus === "error" &&
        (!latestRun.startedAt ||
          record.updatedAtMs > Date.parse(latestRun.startedAt));
      return {
        ...EMPTY,
        outcome: triggerFailed ? "failed" : outcome,
        lastStartedAt: latestRun.startedAt,
        lastDoneAt:
          maintenanceRuns.find((run) => run.status === "completed")?.endedAt ??
          null,
        lastDurationMs: durations.at(-1) ?? null,
        durationHistoryMs: durations,
        waitCause:
          !triggerFailed && outcome === "waiting" ? latestRun.status : null,
        lastError: triggerFailed
          ? errorText(record?.lastError)
          : outcome === "failed"
            ? errorText(latestRun.failureCode ?? latestRun.dispatchError)
            : null,
      };
    }
    if (job.carrier !== "pass") return { ...EMPTY, outcome: "unobserved" };

    const runPurposeKey = JOB_RUN_PURPOSES[job.key];
    const runSummary = runPurposeKey
      ? summarizeJobRuns(runsByPurpose.get(runPurposeKey) ?? [])
      : null;
    // Jobs CronGateDO does not track keep no row Cubby can read.
    if (!record && !runSummary) {
      return { ...EMPTY, outcome: gate ? "never" : "unobserved" };
    }
    const projected = record
      ? projectCronJob(record)
      : { ...EMPTY, outcome: "never" as const };
    if (!runSummary || projected.outcome === "failed") return projected;
    if (runSummary.outcome === "failed") {
      return {
        ...projected,
        outcome: "failed",
        lastStartedAt: projected.lastStartedAt ?? runSummary.latestStartedAt,
        waitCause: runSummary.waitCause ?? projected.waitCause,
        attempts: runSummary.consecutiveFailures,
        lastError: runSummary.lastError,
      };
    }
    if (projected.outcome !== "running" && runSummary.outcome === "running") {
      return {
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
        ...projected,
        outcome: "waiting",
        lastStartedAt: projected.lastStartedAt ?? runSummary.latestStartedAt,
        availableAt: runSummary.availableAt ?? projected.availableAt,
        waitCause: runSummary.waitCause,
        lastError: runSummary.lastError ?? projected.lastError,
      };
    }
    return projected;
  };

  const jobs = SCHEDULED_JOBS.map((job): ScheduledJob => ({
    key: job.key,
    label: job.label,
    description: job.description,
    cadence: job.cadence,
    carrier: job.carrier,
    schedule: job.schedule,
    quietHoursGated: job.quietHoursGated,
    passName: job.passName,
    nextRunAt: nextRunAt(job),
    ...projectJob(job),
  }));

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
