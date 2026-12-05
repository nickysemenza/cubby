import { parseShortcodeFor } from "@cubby/schemas/identifiers";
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
import { z } from "zod";

import {
  householdDateTime,
  householdLocalDate,
  nextMailCheck,
  quietHoursEnd,
  shiftPlainDate,
} from "~/lib/household-date";
import { getDatabaseFreshnessNamespace } from "~/server/cf-env";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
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
  /** The Pass row key the schedule starts; `startPass` defaults to `default`. */
  passKey?: string;
};

const TWICE_DAILY = "07:00 & 19:00 PT";
const DAILY = "Daily 07:00 PT";

/**
 * Every scheduled or recurring job, in the order `server/worker/scheduled.ts`
 * and `server/worker/mail-check.ts` start them. Pass names come from their
 * definitions where the module is cheap to load; the rest are literals checked
 * against `purchase-discovery-pass.ts`, `shop/operations/sync.ts`,
 * `runs/reconcile-pass.ts`, `retention-pass.ts` and `embedding/module.ts`,
 * whose import graphs a status read should not pull in.
 */
export const SCHEDULED_JOBS = [
  {
    key: "mailbox-discovery",
    label: "Gmail discovery",
    description: "Scans each connected Gmail mailbox for new order mail.",
    cadence: "twice_daily",
    carrier: "pass",
    schedule: TWICE_DAILY,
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
      "Releases parked configuration, rendition and sweep probes so they retry in daylight.",
    cadence: "twice_daily",
    carrier: "sweep",
    schedule: TWICE_DAILY,
    quietHoursGated: true,
    passName: null,
  },
  {
    key: "funding-resume",
    label: "Funding resume",
    description:
      "Wakes work paused for AI funding once a funding source is usable again.",
    cadence: "twice_daily",
    carrier: "sweep",
    schedule: TWICE_DAILY,
    quietHoursGated: true,
    passName: null,
  },
  {
    key: "stall-watchdog",
    label: "Stall watchdog",
    description:
      "Nudges running Runs whose work stalled with no live lease or known wait, on every hourly tick before the mail check.",
    cadence: "hourly",
    carrier: "sweep",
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
    carrier: "sweep",
    schedule: TWICE_DAILY,
    quietHoursGated: true,
    passName: null,
  },
  {
    key: "daily-maintenance",
    label: "Daily maintenance",
    description: "Runs the household maintenance Run once a day.",
    cadence: "daily_upkeep",
    carrier: "run",
    schedule: DAILY,
    quietHoursGated: true,
    passName: null,
  },
  {
    key: "runs-reconcile",
    label: "Run reconcile",
    description:
      "Projects every stopped execution onto its Run and retires ended Run work.",
    cadence: "daily_upkeep",
    carrier: "pass",
    schedule: DAILY,
    quietHoursGated: true,
    passName: "runs.reconcile",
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

const durationSamples = z
  .array(z.object({ ms: z.number().nonnegative(), at: z.string() }))
  .catch([]);

/** A Pass row's state; `cancelled` has no job outcome of its own. */
const passState = {
  done: "done",
  cancelled: "cancelled",
  running: "running",
  failed: "failed",
  waiting: "waiting",
} as const;

type PassRow = {
  name: string;
  key: string;
  state: (typeof passState)[keyof typeof passState];
  admittedAt: string | null;
  doneAt: string | null;
  availableAt: string | null;
  waitCause: string | null;
  attempts: number;
  lastError: string | null;
  durationHistory: unknown;
};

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

/** The slot `DB_FRESHNESS` acknowledged; null when unreachable, so the Pass row answers. */
async function acknowledgedMailCheck(): Promise<string | null> {
  const namespace = getDatabaseFreshnessNamespace();
  if (!namespace) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const owner = namespace.getByName("household", { locationHint: "wnam" });
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), DO_TIMEOUT_MS);
    });
    return (await Promise.race([owner.lastMailCheck(), timeout])) ?? null;
  } catch (error) {
    log.warn("mail-check acknowledgement read failed", { error });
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

export async function readScheduledJobs(db: Database): Promise<ScheduledJobs> {
  const now = new Date();
  const day = householdLocalDate(now);
  const wanted = SCHEDULED_JOBS.flatMap((job: ScheduledJobEntry) =>
    job.carrier === "pass" && job.passName
      ? [{ name: job.passName, key: job.passKey ?? "default" }]
      : [],
  );
  const acknowledged = acknowledgedMailCheck();
  const { rows } = await repositoryQueries(db).execute<{
    passes: PassRow[];
    lastMailCheck: string | null;
    upkeepAdmitted: boolean;
    maintenanceRuns: MaintenanceRow[];
  }>(sql`
    SELECT
      (SELECT coalesce(json_agg(j), '[]'::json) FROM (
        SELECT pass.name, pass.key,
          CASE WHEN pass."doneAt" IS NOT NULL THEN ${passState.done}::text
            WHEN pass."cancelledAt" IS NOT NULL THEN ${passState.cancelled}::text
            WHEN pass."claimToken" IS NOT NULL AND pass."claimDeadline" > now() THEN ${passState.running}::text
            WHEN pass.attempts >= pass."maxAttempts" OR pass."lastError" IS NOT NULL THEN ${passState.failed}::text
            ELSE ${passState.waiting}::text END AS state,
          ${isoText(sql`pass."admittedAt"`)} AS "admittedAt",
          ${isoText(sql`pass."doneAt"`)} AS "doneAt",
          CASE WHEN isfinite(pass."availableAt") THEN ${isoText(sql`pass."availableAt"`)} END AS "availableAt",
          pass."waitCause", pass.attempts, pass."lastError", pass."durationHistory"
        FROM jsonb_to_recordset(${JSON.stringify(wanted)}::jsonb) AS w(name text, key text)
        JOIN "Pass" pass ON pass.name = w.name AND pass.key = w.key
      ) j) AS passes,
      (SELECT key FROM "Pass" WHERE name = ${"mail.check"} AND key NOT LIKE ${"%/upkeep"}
        ORDER BY key DESC LIMIT 1) AS "lastMailCheck",
      EXISTS (SELECT FROM "Pass" WHERE name = ${"mail.check"}
        AND key = ANY(${textArrayParam([`${day}/07`, `${day}/19`, `${day}/upkeep`])})) AS "upkeepAdmitted",
      (SELECT coalesce(json_agg(m), '[]'::json) FROM (
        SELECT shortcode, status,
          ${isoText(sql`"startedAt"`)} AS "startedAt", ${isoText(sql`"endedAt"`)} AS "endedAt",
          "failureCode", "dispatchError",
          CASE WHEN "endedAt" IS NOT NULL
            THEN greatest(0, extract(epoch FROM "endedAt" - "startedAt") * 1000)::float8 END AS "durationMs"
        FROM "Run" run WHERE purpose = ${"maintenance"} AND ${notDeleted("run")}
        ORDER BY "createdAt" DESC, id DESC LIMIT 10
      ) m) AS "maintenanceRuns"`);
  const row = rows[0];
  const passes = new Map(
    (row?.passes ?? []).map((pass) => [`${pass.name}\u0000${pass.key}`, pass]),
  );
  const maintenanceRuns = row?.maintenanceRuns ?? [];
  const latestRun = maintenanceRuns[0];
  const lastMailCheck = (await acknowledged) ?? row?.lastMailCheck ?? null;

  const quietEnd = quietHoursEnd(now);
  const nextTickAt = nextMailCheck(now);
  // The upkeep (and the maintenance Run) is admitted by the first mail-check
  // tick of a household day, or by an explicit drain; once any of today's
  // `mail.check` rows exists the next chance is tomorrow 07:00, otherwise it is
  // the next hourly tick the worker acts on.
  const nextUpkeepAt = row?.upkeepAdmitted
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
    if (job.carrier === "run") {
      if (!latestRun) return { ...base, ...empty, outcome: "never" };
      const outcome = runOutcome(latestRun.status);
      const durations = maintenanceRuns
        .filter((run) => run.status === "completed" && run.durationMs !== null)
        .map((run) => run.durationMs ?? 0)
        .reverse();
      return {
        ...base,
        ...empty,
        outcome,
        lastStartedAt: latestRun.startedAt,
        lastDoneAt:
          maintenanceRuns.find((run) => run.status === "completed")?.endedAt ??
          null,
        lastDurationMs: durations.at(-1) ?? null,
        durationHistoryMs: durations,
        waitCause: outcome === "waiting" ? latestRun.status : null,
        lastError:
          outcome === "failed"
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
    const samples = durationSamples.parse(pass.durationHistory).slice(-10);
    const last = samples.at(-1);
    const open = pass.state !== "done" && pass.state !== "cancelled";
    return {
      ...base,
      // A Pass row has no outcome of its own for a cancellation.
      outcome: pass.state === "cancelled" ? "failed" : pass.state,
      lastStartedAt:
        pass.admittedAt ??
        (last ? new Date(Date.parse(last.at) - last.ms).toISOString() : null),
      lastDoneAt: pass.doneAt,
      lastDurationMs: last?.ms ?? null,
      durationHistoryMs: samples.map((sample) => sample.ms),
      availableAt: open ? pass.availableAt : null,
      waitCause: open ? pass.waitCause : null,
      attempts: pass.attempts,
      lastError:
        machineryErrorText(pass.lastError) ??
        (pass.state === "cancelled" ? "Cancelled" : null),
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
