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
import { HOSTED_TURN_RETIREMENT_PASS } from "~/server/domains/run/repo/run-work-retirement";
import {
  DERIVED_SNAPSHOT_KEY,
  DERIVED_SNAPSHOT_PASS,
} from "~/server/generic/derived/repo/snapshot-state";
import {
  EMBEDDING_SYNC_KEY,
  EMBEDDING_SYNC_PASS,
} from "~/server/generic/embedding/module";
import { machineryErrorText } from "~/server/kernel/error-presentation";
import { recheckCausePass } from "~/server/kernel/recheck-cause";
import { isoText } from "~/server/kernel/sql-time";
import { retryDoCall } from "~/server/lib/do-retry";
import { getHouseholdMachineryStub } from "~/server/machinery/client";
import type {
  ScheduledPassEntry,
  ScheduleStateSnapshot,
} from "~/server/machinery/household/rpc";

const log = createLogger("scheduled-jobs");

type ScheduledJobEntry = Pick<
  ScheduledJob,
  | "key"
  | "label"
  | "description"
  | "cadence"
  | "carrier"
  | "schedule"
  | "quietHoursGated"
  | "passName"
> & {
  /** The scheduled pass key; defaults to `default`. */
  passKey?: string;
};

const TWICE_DAILY = "07:00 & 19:00 PT";
const DAILY = "Daily 07:00 PT";

/**
 * Every scheduled or recurring job admitted by `HouseholdMachineryDO`
 * (`admitDaytimeSlot` & `checkStaleRuns`) or driven by events.
 */
const SCHEDULED_JOBS = [
  {
    key: "mailbox-discovery",
    label: "Gmail discovery",
    description:
      "Scans each connected Gmail mailbox for new order mail every daytime hour, skipping Run creation when there are no new messages.",
    cadence: "hourly",
    carrier: "pass",
    schedule: "Hourly 07:00–22:00 PT",
    quietHoursGated: true,
    passName: "purchase.mailbox-discovery",
  },
  {
    key: "shop-sync",
    label: "Shop MCP sync",
    description:
      "Syncs recent Shop orders for every Member with a connected Shop account.",
    cadence: "twice_daily",
    carrier: "pass",
    schedule: TWICE_DAILY,
    quietHoursGated: true,
    passName: "shop.discovery",
  },
  {
    key: "order-history-sync",
    label: "Order history sync",
    description:
      "Reviews retained order evidence against recorded orders in bounded pages.",
    cadence: "twice_daily",
    carrier: "pass",
    schedule: TWICE_DAILY,
    quietHoursGated: true,
    passName: "purchase.recorded-order-history",
  },
  {
    key: "parked-probe-release",
    label: "Parked probe release",
    description:
      "Releases parked configuration, rendition and sweep probes in daylight; skipped when HouseholdMachineryDO reports no parked probes.",
    cadence: "twice_daily",
    carrier: "pass",
    schedule: TWICE_DAILY,
    quietHoursGated: true,
    passName: "probe.release",
  },
  {
    key: "funding-resume",
    label: "Funding resume",
    description:
      "Wakes work paused for AI funding once a funding source is usable again; skipped when HouseholdMachineryDO reports no funding waiters.",
    cadence: "twice_daily",
    carrier: "pass",
    schedule: TWICE_DAILY,
    quietHoursGated: true,
    passName: "funding.resume",
  },
  {
    key: "stall-watchdog",
    label: "Stall watchdog",
    description:
      "Nudges running Run actors whose progress stalled, driven by HouseholdMachineryDO alarms and the hourly watchdog tick.",
    cadence: "hourly",
    carrier: "durable_object",
    schedule: "Hourly 07:00–22:00 PT",
    quietHoursGated: true,
    passName: null,
  },
  {
    key: "oauth-client-prune",
    label: "OAuth client cleanup",
    description:
      "Deletes self-registered OAuth clients that never reached consent within a day.",
    cadence: "twice_daily",
    carrier: "pass",
    schedule: TWICE_DAILY,
    quietHoursGated: true,
    passName: "oauth.prune",
  },
  {
    key: "daily-maintenance",
    label: "Daily maintenance",
    description: "Runs the household maintenance Run once a day.",
    cadence: "daily_upkeep",
    carrier: "run",
    schedule: DAILY,
    quietHoursGated: true,
    passName: "daily.maintenance",
  },
  {
    key: "hosted-turn-retirement",
    label: "Hosted turn retirement",
    description: "Retires hosted agent turns whose Runs no longer need them.",
    cadence: "daily_upkeep",
    carrier: "pass",
    schedule: DAILY,
    quietHoursGated: true,
    passName: HOSTED_TURN_RETIREMENT_PASS,
  },
  {
    key: "retention",
    label: "Retention",
    description:
      "Prunes expired execution history while keeping answers, decisions, evidence and unfinished work.",
    cadence: "daily_upkeep",
    carrier: "pass",
    schedule: DAILY,
    quietHoursGated: true,
    passName: "retention",
  },
  {
    key: "recheck-cause",
    label: "Cause recheck",
    description:
      "Rechecks records holding a gap from an older revision of its cause.",
    cadence: "daily_upkeep",
    carrier: "pass",
    schedule: DAILY,
    quietHoursGated: true,
    passName: recheckCausePass.name,
  },
  {
    key: "purchase-discovery",
    label: "Purchase discovery",
    description:
      "Admits retained mail and order evidence for purchase import in bounded pages.",
    cadence: "daily_upkeep",
    carrier: "pass",
    schedule: DAILY,
    quietHoursGated: true,
    passName: "purchase.discovery",
  },
  {
    key: "embedding-sync",
    label: "Embedding sync",
    description: "Drains pending search embeddings and vector deletions.",
    cadence: "daily_upkeep",
    carrier: "pass",
    schedule: DAILY,
    quietHoursGated: true,
    passName: EMBEDDING_SYNC_PASS,
    passKey: EMBEDDING_SYNC_KEY,
  },
  {
    key: "photo-embedding-sync",
    label: "Photo embedding sync",
    description: "Drains pending photo vectors and vector deletions.",
    cadence: "daily_upkeep",
    carrier: "pass",
    schedule: DAILY,
    quietHoursGated: true,
    passName: "photo-embedding.sync",
    passKey: EMBEDDING_SYNC_KEY,
  },
  {
    key: "derived-rebuild",
    label: "Derived rebuild",
    description:
      "Requests a fresh cycle of derived snapshots such as quality scores and gap views.",
    cadence: "daily_upkeep",
    carrier: "pass",
    schedule: DAILY,
    quietHoursGated: true,
    passName: DERIVED_SNAPSHOT_PASS,
    passKey: DERIVED_SNAPSHOT_KEY,
  },
  {
    key: "calendar-feed",
    label: "Calendar feed",
    description:
      "CalendarFeedDurableObject publishes the household CalDAV and VTODO feed as records change.",
    cadence: "event_driven",
    carrier: "durable_object",
    schedule: "On demand",
    quietHoursGated: false,
    passName: null,
  },
  {
    key: "shop-rate-limit",
    label: "Shop rate-limit gate",
    description:
      "ShopAccountDurableObject holds each Member's Shop session and spaces calls under Shop's rate limit.",
    cadence: "event_driven",
    carrier: "durable_object",
    schedule: "On demand",
    quietHoursGated: false,
    passName: null,
  },
] as const satisfies readonly ScheduledJobEntry[];

type MaintenanceRow = {
  shortcode: string;
  status: string;
  startedAt: string | null;
  endedAt: string | null;
  failureCode: string | null;
  dispatchError: string | null;
  durationMs: number | null;
};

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
  if (
    pass.state === "running" &&
    pass.claimToken &&
    pass.claimDeadline &&
    Date.parse(pass.claimDeadline) > nowMs
  ) {
    return "running";
  }
  if (pass.state === "idle") {
    return pass.lastDoneAt ? "done" : "never";
  }
  if (
    pass.state === "failed" ||
    pass.attempts >= pass.maxAttempts ||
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
  const [machinery, maintenanceResult] = await Promise.all([
    readMachinerySchedule(),
    repositoryQueries(db).execute<MaintenanceRow>(sql`
      SELECT shortcode, status,
        ${isoText(sql`"startedAt"`)} AS "startedAt", ${isoText(sql`"endedAt"`)} AS "endedAt",
        "failureCode", "dispatchError",
        CASE WHEN "endedAt" IS NOT NULL
          THEN greatest(0, extract(epoch FROM "endedAt" - "startedAt") * 1000)::float8 END AS "durationMs"
      FROM "Run" run WHERE purpose = ${runPurpose.enum.maintenance} AND ${notDeleted("run")}
      ORDER BY "createdAt" DESC, id DESC LIMIT 10`),
  ]);

  const passes = new Map(
    machinery.passes.map((pass) => [`${pass.name}\u0000${pass.key}`, pass]),
  );
  const maintenanceRuns = maintenanceResult.rows;
  const latestRun = maintenanceRuns[0];
  const lastMailCheck = machinery.schedule?.lastMailCheckSlot ?? null;
  const upkeepAdmitted = (machinery.schedule?.lastUpkeepDay ?? "") >= day;

  const quietEnd = quietHoursEnd(now);
  const nextTickAt = nextMailCheck(now);
  const nextUpkeepAt = upkeepAdmitted
    ? householdDateTime(shiftPlainDate(day, 1), QUIET_HOURS_END * 60)
    : nextHourlyTick(now);

  const nextRunAt = (job: ScheduledJobEntry): string | null => {
    if (job.cadence === "event_driven") return null;
    if (job.cadence === "hourly") return nextHourlyTick(now).toISOString();
    return (
      job.cadence === "daily_upkeep" ? nextUpkeepAt : nextTickAt
    ).toISOString();
  };

  const jobs = SCHEDULED_JOBS.map((job: ScheduledJobEntry): ScheduledJob => {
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
        .filter((run) => run.status === "completed" && run.durationMs !== null)
        .map((run) => run.durationMs ?? 0)
        .reverse();
      const triggerFailed =
        triggerPass?.state === "failed" &&
        triggerPass.lastError !== null &&
        (!latestRun.startedAt ||
          Date.parse(triggerPass.updatedAt) > Date.parse(latestRun.startedAt));
      return {
        ...base,
        ...empty,
        outcome: triggerFailed ? "failed" : outcome,
        lastStartedAt: latestRun.startedAt,
        lastDoneAt:
          maintenanceRuns.find((run) => run.status === "completed")?.endedAt ??
          null,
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
    const pass = passes.get(`${job.passName}\u0000${job.passKey ?? "default"}`);
    if (!pass) return { ...base, ...empty, outcome: "never" };
    return {
      ...base,
      ...projectScheduledPass(pass, nowMs),
    };
  });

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
