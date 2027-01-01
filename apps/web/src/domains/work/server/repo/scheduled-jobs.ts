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
import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  householdDateTime,
  householdHour,
  householdLocalDate,
  quietHoursEnd,
  shiftPlainDate,
} from "~/lib/household-date";
import {
  daytimeSyncSlotHour,
  householdWeekStart,
  nextMailCheck,
  scheduleLabel,
} from "~/lib/household-schedule";
import {
  LIVE_SCHEDULED_JOB_DESCRIPTORS,
  LIVE_SCHEDULED_JOB_KEYS,
  STATIC_EVENT_DRIVEN_JOB_DESCRIPTORS,
  type ScheduledJobDescriptor,
} from "~/lib/schedule-descriptors";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { isoTimestampSql } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import type {
  CronGateJobRecord,
  CronGateSweepProgress,
  CronGateStatus,
} from "~/server/machinery/cron-gate/rpc";
import {
  readLiveWithNightSnapshot,
  writeNightSnapshot,
} from "~/server/observability/snapshot-cache";

import { readCronGate } from "./read-cron-gate";

const SCHEDULED_JOBS: readonly ScheduledJobDescriptor[] = [
  ...LIVE_SCHEDULED_JOB_DESCRIPTORS,
  ...STATIC_EVENT_DRIVEN_JOB_DESCRIPTORS,
];

const ERROR_TEXT_MAX_CHARS = 16 * 1024;

/** Credentials are scrubbed before the diagnostic length cap. */
const errorText = (raw: string | null | undefined) =>
  raw ? raw.slice(0, ERROR_TEXT_MAX_CHARS) : null;

const msIso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

const recentRunRowSchema = z.object({
  purpose: z.string(),
  shortcode: z.string(),
  status: z.string(),
  livePhase: z.string().nullable(),
  liveDetail: z.string().nullable(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  failureCode: z.string().nullable(),
  dispatchError: z.string().nullable(),
  waitingUntil: z.string().nullable(),
  durationMs: z.number().nullable(),
});
export const scheduledJobRunsSnapshotSchema = z.object({
  runs: z.array(recentRunRowSchema),
});
type RecentJobRunRow = z.infer<typeof recentRunRowSchema>;
type RecentRunRow = RecentJobRunRow;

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

function summarizeJobRuns(
  runs: readonly RecentRunRow[],
  now: Date,
  retained = false,
) {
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
  const completedDurations = active
    .filter((run) => run.status === "completed" && run.durationMs !== null)
    .map((run) => run.durationMs!)
    .slice(0, 10)
    .reverse();
  const base: {
    latestStartedAt: string | null;
    latestDoneAt: string | null;
    latestDurationMs: number | null;
    durationHistoryMs: number[];
    waitCause: string | null;
    availableAt: string | null;
  } = {
    latestStartedAt: latest.startedAt,
    latestDoneAt:
      active.find((run) => run.status === "completed")?.endedAt ?? null,
    latestDurationMs: latest.durationMs ?? completedDurations.at(-1) ?? null,
    durationHistoryMs: completedDurations,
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
    if (retained) {
      return {
        ...base,
        outcome: "unobserved" as const,
        consecutiveFailures: 0,
        lastError: null,
      };
    }
    if (latest.failureCode === "rate_limited") {
      return {
        ...base,
        outcome: "waiting" as const,
        consecutiveFailures: 0,
        waitCause: "rate_limit",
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

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const STALE_RUNNING_MS = 2 * HOUR_MS;

/** The next 15-minute daytime cron tick: quiet hours return early. */
function nextFifteenMinuteTick(now: Date): Date {
  const quarter = new Date(
    (Math.floor(now.getTime() / FIFTEEN_MINUTES_MS) + 1) * FIFTEEN_MINUTES_MS,
  );
  return quietHoursEnd(quarter) ?? quarter;
}

/** The next hourly cron tick the worker acts on: quiet hours return early. */
function nextHourlyTick(now: Date): Date {
  const hour = new Date((Math.floor(now.getTime() / HOUR_MS) + 1) * HOUR_MS);
  return quietHoursEnd(hour) ?? hour;
}

/** The next hourly tick that opens a daytime sync slot. */
function nextTwoHourTick(now: Date): Date {
  let candidate = nextHourlyTick(now);
  for (let i = 0; i < 24; i += 1) {
    const localHour = householdHour(candidate);
    if (daytimeSyncSlotHour(localHour) === localHour) return candidate;
    const next = new Date(candidate.getTime() + HOUR_MS);
    candidate = quietHoursEnd(next) ?? next;
  }
  return candidate;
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
      const at = run.endedAt ?? run.startedAt;
      samples.push({
        outcome,
        durationMs: run.durationMs,
        ...(at ? { at } : {}),
        ...(run.purpose === runPurpose.enum.maintenance
          ? { runId: parseShortcodeFor("run", run.shortcode) }
          : {}),
      });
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
  const at = msIso(record.lastFinishedAtMs ?? record.lastStartedAtMs);
  return {
    basis: "scheduler",
    samples: [
      {
        outcome: failed ? "failed" : "done",
        durationMs: projected.lastDurationMs,
        ...(at ? { at } : {}),
      },
    ],
    failed: Number(failed),
    settled: 1,
  };
}

export async function loadScheduledJobRuns(
  db: Database,
): Promise<RecentRunRow[]> {
  const recentRunsResult = await repositoryQueries(db)
    .execute<RecentRunRow>(sql`
    WITH ranked AS (
      SELECT purpose, shortcode, status,
        CASE WHEN status = ${runStatus.enum.running} THEN "liveProgress"->>'phase' END AS "livePhase",
        CASE WHEN status = ${runStatus.enum.running} THEN coalesce("liveProgress"->>'detail', "liveProgress"->>'currentItem') END AS "liveDetail",
        ${isoTimestampSql(sql`"startedAt"`)} AS "startedAt", ${isoTimestampSql(sql`"endedAt"`)} AS "endedAt",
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
    ORDER BY purpose, rn`);
  return recentRunsResult.rows;
}

export function projectScheduledJobs(
  recentRuns: readonly RecentRunRow[] | null,
  gate: CronGateStatus | null,
  now: Date,
  options: { observedAt?: string; retained?: boolean } = {},
): ScheduledJobs {
  const runsAvailable = recentRuns !== null;
  const retained = options.retained ?? false;
  const observedAt = options.observedAt ?? now.toISOString();
  const day = householdLocalDate(now);

  const cronJobs = new Map<string, CronGateJobRecord>(
    (gate?.jobs ?? []).map((job) => [job.jobKey, job]),
  );
  const runsByPurpose = new Map<string, RecentRunRow[]>();
  for (const row of recentRuns ?? []) {
    const list = runsByPurpose.get(row.purpose) ?? [];
    list.push(row);
    runsByPurpose.set(row.purpose, list);
  }
  const maintenanceRuns = (
    runsByPurpose.get(runPurpose.enum.maintenance) ?? []
  ).slice(0, 10);
  const latestRun = maintenanceRuns[0];
  const currentMaintenanceRun =
    retained && latestRun?.status === "running"
      ? maintenanceRuns.find((run) => run.status !== "running")
      : latestRun;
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
    if (job.cadence === "every_fifteen_minutes")
      return nextFifteenMinuteTick(now).toISOString();
    if (job.cadence === "every_two_hours")
      return nextTwoHourTick(now).toISOString();
    if (job.cadence === "twice_daily") return nextMailCheck(now).toISOString();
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

  const projectUnavailableRunJob = (
    record: CronGateJobRecord | undefined,
  ): JobProjection => {
    if (
      record &&
      (record.lastStatus === "running" || record.lastStatus === "error")
    ) {
      return projectCronJob(record);
    }
    return {
      ...(record ? projectCronJob(record) : EMPTY),
      outcome: "unobserved",
    };
  };

  const projectMaintenanceJob = (
    record: CronGateJobRecord | undefined,
  ): JobProjection => {
    if (!runsAvailable) return projectUnavailableRunJob(record);
    if (!latestRun) {
      return record
        ? projectCronJob(record)
        : { ...EMPTY, outcome: gate ? "never" : "unobserved" };
    }
    const durations = maintenanceRuns
      .filter((run) => run.status === "completed" && run.durationMs !== null)
      .map((run) => run.durationMs ?? 0)
      .reverse();
    const lastCompletedAt =
      maintenanceRuns.find((run) => run.status === "completed")?.endedAt ??
      null;
    if (retained && latestRun.status === "running") {
      // Only a gate observation from after this Run began can settle it.
      // CronGate also returns placeholders that have no status.
      if (
        record?.lastStatus &&
        latestRun.startedAt &&
        record.updatedAtMs >= Date.parse(latestRun.startedAt)
      ) {
        const projectedRecord = projectCronJob(record);
        return {
          ...projectedRecord,
          lastDoneAt: projectedRecord.lastDoneAt ?? lastCompletedAt,
          lastDurationMs:
            projectedRecord.lastDurationMs ?? durations.at(-1) ?? null,
          durationHistoryMs:
            durations.length > 0
              ? durations
              : projectedRecord.durationHistoryMs,
        };
      }
      return {
        ...EMPTY,
        outcome: "unobserved",
        lastStartedAt: latestRun.startedAt,
        lastDoneAt: lastCompletedAt,
        lastDurationMs: durations.at(-1) ?? null,
        durationHistoryMs: durations,
      };
    }
    const outcome = runOutcome(latestRun.status);
    const triggerFailed =
      record?.lastStatus === "error" &&
      (!latestRun.startedAt ||
        record.updatedAtMs > Date.parse(latestRun.startedAt));
    return {
      ...EMPTY,
      outcome: triggerFailed ? "failed" : outcome,
      lastStartedAt: latestRun.startedAt,
      lastDoneAt: lastCompletedAt,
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
  };

  const projectJob = (job: ScheduledJobDescriptor): JobProjection => {
    const record = cronJobs.get(job.key);
    if (job.carrier === "run") return projectMaintenanceJob(record);
    if (job.carrier !== "pass") return { ...EMPTY, outcome: "unobserved" };

    const runPurposeKey = JOB_RUN_PURPOSES[job.key];
    if (runPurposeKey && !runsAvailable)
      return projectUnavailableRunJob(record);
    const runSummary = runPurposeKey
      ? summarizeJobRuns(runsByPurpose.get(runPurposeKey) ?? [], now, retained)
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
    if (
      projected.outcome === "never" &&
      (runSummary.outcome === "done" || runSummary.outcome === "unobserved")
    ) {
      return {
        ...projected,
        outcome: runSummary.outcome,
        lastStartedAt: projected.lastStartedAt ?? runSummary.latestStartedAt,
        lastDoneAt: runSummary.latestDoneAt,
        lastDurationMs: runSummary.latestDurationMs,
        durationHistoryMs: runSummary.durationHistoryMs,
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
    purpose: string | undefined,
  ): ScheduledJobProgress | null => {
    const pool = JOB_SWEEP_POOLS[job.key];
    const sweep = pool ? sweeps.get(pool) : undefined;
    if (sweep) return sweepProgress(sweep);
    if (retained || outcome !== "running") return null;
    const latest = purpose ? runsByPurpose.get(purpose)?.[0] : undefined;
    return latest ? runProgress(latest) : null;
  };

  const live = new Set<string>(LIVE_SCHEDULED_JOB_KEYS);
  // An admission whose delivery never reported back no longer holds Run now.
  const staleRunning = (projected: JobProjection) =>
    projected.lastStartedAt !== null &&
    Date.parse(projected.lastStartedAt) < now.getTime() - STALE_RUNNING_MS;
  const jobs = SCHEDULED_JOBS.map((job): ScheduledJob => {
    const purpose =
      job.carrier === "run"
        ? runPurpose.enum.maintenance
        : JOB_RUN_PURPOSES[job.key];
    const projected = projectStaggered(job);
    const progress = progressOf(job, projected.outcome, purpose);
    // A live sweep chain is running even after its admission recorded done.
    const outcome =
      progress && projected.outcome !== "failed"
        ? "running"
        : projected.outcome;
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
      schedule: scheduleLabel(job),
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
    observedAt,
    schedulerAvailable: gate !== null,
    runsAvailable,
    timeZone: HOUSEHOLD_TIMEZONE,
    quietHours: {
      startHour: QUIET_HOURS_START,
      endHour: QUIET_HOURS_END,
      active: quietEnd !== null,
      endsAt: quietEnd?.toISOString() ?? null,
    },
    lastMailCheck,
    nextTickAt: nextTwoHourTick(now).toISOString(),
    maintenance: currentMaintenanceRun
      ? {
          runId: parseShortcodeFor("run", currentMaintenanceRun.shortcode),
          status: currentMaintenanceRun.status,
          startedAt: currentMaintenanceRun.startedAt,
          completedAt: currentMaintenanceRun.endedAt,
        }
      : null,
    jobs,
  };
}

/** Live scheduled jobs read (used by mutations that revalidate live). */
export async function readScheduledJobs(db: Database): Promise<ScheduledJobs> {
  const now = new Date();
  const [gate, recentRuns] = await Promise.all([
    readCronGate(),
    loadScheduledJobRuns(db),
  ]);
  return projectScheduledJobs(recentRuns, gate, now);
}

/**
 * Scheduled jobs read that computes live by day (refreshing the retained
 * Durable Object copy when stale) and keeps Postgres asleep during quiet hours
 * by serving the retained Run rows while projecting live CronGate state,
 * schedules, quiet hours, and `canRunNow` from the current clock.
 */
export async function readScheduledJobsSnapshot(
  db: Database,
  options?: { readOnly?: boolean },
): Promise<ScheduledJobs> {
  const now = new Date();
  const [gate, runsSnap] = await Promise.all([
    readCronGate(),
    readLiveWithNightSnapshot(
      "scheduled-jobs:runs",
      scheduledJobRunsSnapshotSchema,
      async () => ({ runs: await loadScheduledJobRuns(db) }),
      options,
    ),
  ]);
  const observedAt = runsSnap.meta.fromCache
    ? (runsSnap.meta.computedAt ?? now.toISOString())
    : now.toISOString();
  return projectScheduledJobs(runsSnap.data?.runs ?? null, gate, now, {
    observedAt,
    retained: runsSnap.meta.fromCache,
  });
}

/**
 * Recompute and persist the retained scheduled-jobs Run copy after a member
 * promotes a job at night (when Postgres is already awake).
 */
export async function refreshScheduledJobsSnapshot(
  db: Database,
  now: Date = new Date(),
): Promise<void> {
  const runs = await loadScheduledJobRuns(db);
  await writeNightSnapshot(
    "scheduled-jobs:runs",
    scheduledJobRunsSnapshotSchema,
    { runs },
    now,
  );
}
