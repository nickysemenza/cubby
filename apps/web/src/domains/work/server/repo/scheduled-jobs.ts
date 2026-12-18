import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import type {
  ScheduledJob,
  ScheduledJobOutcome,
  ScheduledJobProgress,
  ScheduledJobs,
} from "@cubby/schemas/scheduled-jobs";
import {
  HOUSEHOLD_TIMEZONE,
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/schemas/values/client-constants";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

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
import type {
  CronGateJobKey,
  CronGateJobRecord,
  CronGateSweepProgress,
} from "~/server/machinery/cron-gate/rpc";
import {
  LIVE_SCHEDULED_JOB_DESCRIPTORS,
  STATIC_EVENT_DRIVEN_JOB_DESCRIPTORS,
  type ScheduledJobDescriptor,
} from "~/server/machinery/schedule-descriptors";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import { readCronGate } from "./read-cron-gate";

const scheduledJobKey = z.enum(
  // SAFETY: every live descriptor key is a cron gate job key.
  LIVE_SCHEDULED_JOB_DESCRIPTORS.map((job) => job.key as CronGateJobKey),
);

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
  raw ? raw.slice(0, ERROR_TEXT_MAX_CHARS) : null;

const msIso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

type RecentRunRow = {
  purpose: string;
  shortcode: string;
  status: string;
  livePhase: string | null;
  liveDetail: string | null;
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

/** The singleton sweep pool behind a job, whose live chain progress `CronGateDO` keeps. */
const JOB_SWEEP_POOLS: Partial<Record<string, string>> = {
  "derived-rebuild": "derived_snapshot",
  "embedding-sync": "embedding_sync",
  "photo-embedding-sync": "photo_embedding_sync",
  "purchase-discovery": "purchase_discovery",
  retention: "retention",
};

const sweepProgress = (sweep: CronGateSweepProgress): ScheduledJobProgress => ({
  phase: sweep.phase,
  pages: sweep.pages,
  processed: sweep.processed,
  detail: null,
});

const runProgress = (run: RecentRunRow): ScheduledJobProgress | null =>
  run.status === "running" && (run.livePhase || run.liveDetail)
    ? {
        phase: run.livePhase,
        pages: null,
        processed: null,
        detail: run.liveDetail,
      }
    : null;

function summarizeJobRuns(runs: readonly RecentRunRow[], now: Date) {
  const active = runs.filter(
    (run) => run.status !== "cancelled" && run.failureCode !== "user_cancelled",
  );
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
      outcome: "waiting" as const,
      consecutiveFailures: 0,
      waitCause: latest.status,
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
        availableAt:
          latest.waitingUntil && Date.parse(latest.waitingUntil) > now.getTime()
            ? latest.waitingUntil
            : null,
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
  if (
    latest.status === "paused" ||
    latest.status === "paused_offline" ||
    latest.status === "needs_review"
  ) {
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
    outcome:
      latest.status === "completed"
        ? ("done" as const)
        : ("unobserved" as const),
    consecutiveFailures: 0,
    lastError: null,
  };
}

const HOUR_MS = 60 * 60 * 1000;
const STALE_RUNNING_MS = 2 * HOUR_MS;

/** The next hourly cron tick the worker acts on: quiet hours return early. */
function nextHourlyTick(now: Date): Date {
  const hour = new Date((Math.floor(now.getTime() / HOUR_MS) + 1) * HOUR_MS);
  return quietHoursEnd(hour) ?? hour;
}

/** The next two-hour daytime tick aligned to 07:00 PT (07, 09, 11, ... 21 PT). */
function nextTwoHourTick(now: Date): Date {
  let candidate = nextHourlyTick(now);
  for (let i = 0; i < 24; i += 1) {
    const localHour = Number(
      // oxlint-disable-next-line cubby/no-inline-display-format -- extracts the household hour
      new Intl.DateTimeFormat("en-US", {
        timeZone: HOUSEHOLD_TIMEZONE,
        hour: "2-digit",
        hourCycle: "h23",
      }).format(candidate),
    );
    if (localHour >= QUIET_HOURS_END && (localHour - QUIET_HOURS_END) % 2 === 0)
      return candidate;
    const next = new Date(candidate.getTime() + HOUR_MS);
    candidate = quietHoursEnd(next) ?? next;
  }
  return candidate;
}

/** Sunday YYYY-MM-DD starting the household calendar week containing `day`. */
function householdWeekStart(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  const weekday = new Date(Date.UTC(y!, m! - 1, d)).getUTCDay();
  return weekday === 0 ? day : shiftPlainDate(day, -weekday);
}

const runOutcome = (status: string): ScheduledJobOutcome => {
  if (status === "completed") return "done";
  if (status === "cancelled") return "cancelled";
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

function jobHistory(
  runs: readonly RecentRunRow[],
  record: CronGateJobRecord | undefined,
): ScheduledJob["history"] {
  if (runs.length > 0) {
    const samples: NonNullable<ScheduledJob["history"]>["samples"] = [];
    for (const run of runs) {
      if (run.failureCode === "user_cancelled") continue;
      const outcome =
        run.status === "needs_review" &&
        run.endedAt !== null &&
        run.failureCode === "step_failures"
          ? "failed"
          : runOutcome(run.status);
      if (outcome !== "done" && outcome !== "failed") continue;
      samples.push({ outcome, durationMs: run.durationMs });
      if (samples.length === 10) break;
    }
    return samples.length > 0
      ? {
          basis: "run",
          failed: samples.filter((sample) => sample.outcome === "failed")
            .length,
          settled: samples.length,
          samples: samples.reverse(),
        }
      : null;
  }
  if (record?.lastStatus !== "ok" && record?.lastStatus !== "error")
    return null;
  const projected = projectCronJob(record);
  const failed = record.lastStatus === "error";
  return {
    basis: "scheduler",
    samples: [
      {
        outcome: failed ? "failed" : "done",
        durationMs: projected.lastDurationMs,
      },
    ],
    failed: Number(failed),
    settled: 1,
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
          CASE WHEN status = ${runStatus.enum.running} THEN "liveProgress"->>'phase' END AS "livePhase",
          CASE WHEN status = ${runStatus.enum.running} THEN coalesce("liveProgress"->>'detail', "liveProgress"->>'currentItem') END AS "liveDetail",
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
      SELECT purpose, shortcode, status, "livePhase", "liveDetail", "startedAt", "endedAt", "failureCode", "dispatchError", "waitingUntil", "durationMs"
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
  const mailDiscoveryRecord = cronJobs.get("mailbox-discovery");
  const lastMailCheck =
    msIso(
      mailDiscoveryRecord?.lastFinishedAtMs ??
        mailDiscoveryRecord?.lastStartedAtMs ??
        null,
    ) ??
    runsByPurpose.get(runPurpose.enum.mail_discovery)?.[0]?.startedAt ??
    null;
  const sweeps = new Map(
    (gate?.sweeps ?? []).map((sweep) => [sweep.pool, sweep]),
  );
  const quietEnd = quietHoursEnd(now);
  const nextTickAt = nextMailCheck(now);
  const staggerMs = (job: ScheduledJobDescriptor) =>
    job.staggerMinutes * 60_000;
  const weekStart = householdWeekStart(day);
  /** Admitted for the current day/week, but its staggered queue delivery has not run yet. */
  const staggeredUntil = (job: ScheduledJobDescriptor): number | null => {
    const record = cronJobs.get(job.key);
    const slotFloor = job.cadence === "weekly_upkeep" ? weekStart : day;
    if (
      (job.cadence !== "daily_upkeep" && job.cadence !== "weekly_upkeep") ||
      !job.staggerMinutes ||
      record?.lastStatus !== "running" ||
      (record.lastSlot ?? "") < slotFloor ||
      record.lastStartedAtMs === null
    )
      return null;
    const dueAt = record.lastStartedAtMs + staggerMs(job);
    return dueAt > now.getTime() ? dueAt : null;
  };
  const nextRunAt = (job: ScheduledJobDescriptor): string | null => {
    if (job.cadence === "event_driven") return null;
    if (job.cadence === "every_two_hours")
      return nextTwoHourTick(now).toISOString();
    if (job.cadence === "twice_daily") return nextTickAt.toISOString();
    if (!gate) return null;
    const pending = staggeredUntil(job);
    if (pending !== null) return new Date(pending).toISOString();
    if (job.cadence === "weekly_upkeep") {
      const admitted = (cronJobs.get(job.key)?.lastSlot ?? "") >= weekStart;
      const slot = admitted
        ? householdDateTime(shiftPlainDate(weekStart, 7), QUIET_HOURS_END * 60)
        : nextHourlyTick(now);
      return new Date(slot.getTime() + staggerMs(job)).toISOString();
    }
    const admitted = (cronJobs.get(job.key)?.lastSlot ?? "") >= day;
    const slot = admitted
      ? householdDateTime(shiftPlainDate(day, 1), QUIET_HOURS_END * 60)
      : nextHourlyTick(now);
    return new Date(slot.getTime() + staggerMs(job)).toISOString();
  };

  const projectJob = (job: ScheduledJobDescriptor): JobProjection => {
    const record = cronJobs.get(job.key);
    if (job.carrier === "run") {
      if (!latestRun) {
        return record
          ? projectCronJob(record)
          : { ...EMPTY, outcome: gate ? "never" : "unobserved" };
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
      ? summarizeJobRuns(runsByPurpose.get(runPurposeKey) ?? [], now)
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

  /** The staggered wait reads as waiting, not running, until delivery. */
  const projectStaggered = (job: ScheduledJobDescriptor): JobProjection => {
    const projected = projectJob(job);
    const pending = staggeredUntil(job);
    if (pending === null || projected.outcome !== "running") return projected;
    return {
      ...projected,
      outcome: "waiting",
      waitCause: "staggered",
      availableAt: new Date(pending).toISOString(),
    };
  };

  const progressOf = (
    job: ScheduledJobDescriptor,
    outcome: ScheduledJobOutcome,
  ): ScheduledJobProgress | null => {
    const pool = JOB_SWEEP_POOLS[job.key];
    const sweep = pool ? sweeps.get(pool) : undefined;
    if (sweep) return sweepProgress(sweep);
    if (outcome !== "running") return null;
    const purpose =
      job.carrier === "run"
        ? runPurpose.enum.maintenance
        : JOB_RUN_PURPOSES[job.key];
    const latest = purpose ? runsByPurpose.get(purpose)?.[0] : undefined;
    return latest ? runProgress(latest) : null;
  };

  const live = new Set(LIVE_SCHEDULED_JOB_DESCRIPTORS.map((job) => job.key));
  // An admission whose delivery never reported back no longer holds Run now.
  const staleRunning = (projected: JobProjection) =>
    projected.lastStartedAt !== null &&
    Date.parse(projected.lastStartedAt) < now.getTime() - STALE_RUNNING_MS;
  const jobs = SCHEDULED_JOBS.map((job): ScheduledJob => {
    const projected = projectStaggered(job);
    const progress = progressOf(job, projected.outcome);
    // A live sweep chain is running even after its admission recorded done.
    const outcome =
      progress && projected.outcome !== "failed"
        ? "running"
        : projected.outcome;
    const purpose =
      job.carrier === "run"
        ? runPurpose.enum.maintenance
        : JOB_RUN_PURPOSES[job.key];
    return {
      key: job.key,
      history: jobHistory(
        purpose ? (runsByPurpose.get(purpose) ?? []) : [],
        cronJobs.get(job.key),
      ),
      label: job.label,
      description: job.description,
      cadence: job.cadence,
      carrier: job.carrier,
      schedule: job.schedule,
      quietHoursGated: job.quietHoursGated,
      passName: job.passName,
      nextRunAt: nextRunAt(job),
      staggerMinutes: job.staggerMinutes,
      ...projected,
      outcome,
      canRunNow:
        live.has(job.key) &&
        (outcome !== "running" || (!progress && staleRunning(projected))),
      progress,
    };
  });

  return {
    observedAt: now.toISOString(),
    schedulerAvailable: gate !== null,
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

export type RunScheduledJobNowResult = {
  started: boolean;
  reason?: "enqueued" | "already_running" | "unknown_job";
};

/**
 * A member's Run now for one live scheduled job: enqueued at once, without
 * its daily stagger and past quiet hours, unless the job is already running.
 */
export async function runScheduledJobNow(
  db: Database,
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
  const started = await enqueueBackgroundJob({
    version: BACKGROUND_JOB_MESSAGE_VERSION,
    kind: "scheduled_job",
    jobKey: key.data,
    manual: true,
  });
  return started ? { started: true, reason: "enqueued" } : { started: false };
}
