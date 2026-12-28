import {
  AGENT_AUTHORIZATION_REQUIRED,
  AGENT_AUTHORIZATION_WAIT,
} from "@cubby/schemas/import-run-agent";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import {
  runPurpose,
  runStatus,
  shopSyncInput,
  type RunProgressEvent,
} from "@cubby/schemas/run-fields";
import {
  runHealth,
  type RunHealth,
  type RunWaitingOn,
} from "@cubby/schemas/run-health";
import { runStepState } from "@cubby/schemas/run-step";
import { runStatusEnded } from "@cubby/schemas/run-work-progress";
import { sql, type SQL } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import { isoText } from "~/domains/run/server/repo/run-timing";
import {
  SHOP_RATE_LIMIT_LABEL,
  SHOP_RATE_LIMIT_WAIT,
} from "~/domains/run/shop-rate-limit-wait";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";

/** The claim a live run turn holds in health: its stall cutoff, not a timer. */
const RUN_ACTOR_CLAIM = "run_actor";
const phaseWaitCause = runHealth.shape.phases.element.shape.waitCause;

/** The retry recorded on a rate-limited backfill, before its queue backstop. */
export const shopRateLimitWaitSql = (id: SQL) => sql`
  SELECT ${isoText(sql`retry.at AT TIME ZONE 'UTC'`)} AS until
  FROM "Run" r
  CROSS JOIN LATERAL (
    SELECT CASE WHEN r.progress->>'waitingUntil' ~ ${"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$"}
      AND pg_input_is_valid(r.progress->>'waitingUntil', 'timestamp with time zone')
      THEN (r.progress->>'waitingUntil')::timestamptz END AS at
  ) retry
  WHERE r.id = ${id}
    AND ${notDeleted("r")}
    AND r.purpose = ${runPurpose.enum.shop_sync}
    AND r.status = ${runStatus.enum.running}
    AND r."endedAt" IS NULL
    AND r.input->>'mode' = ${shopSyncInput.shape.mode.enum.backfill}
    AND r."failureCode" = ${"rate_limited"}
    AND retry.at > now()`;

const runStepWaitSql = (id: SQL) => sql`
  SELECT CASE WHEN s."pausedUntil" IS NULL THEN ${"paused"}::text ELSE ${"timer"}::text END AS cause,
    ${isoText(sql`s."pausedUntil"`)} AS until, coalesce(s."pausedReason", s.label) AS detail
  FROM "RunStep" s
  WHERE s."runId" = ${id}
    AND (s.state = ${runStepState.enum.paused}
      OR (s.state = ${runStepState.enum.waiting} AND s."pausedUntil" > now()))
  ORDER BY s."pausedUntil" NULLS LAST, s.position LIMIT 1`;

/** The provider retry leads a generic step timer while the backfill is waiting. */
export const runWaitSql = (id: SQL) => sql`
  SELECT cause, until, detail FROM (
    SELECT 0 AS priority, ${SHOP_RATE_LIMIT_WAIT}::text AS cause, shop.until,
      ${SHOP_RATE_LIMIT_LABEL}::text AS detail
    FROM (${shopRateLimitWaitSql(id)}) shop
    UNION ALL
    SELECT 1, step.* FROM (${runStepWaitSql(id)}) step
  ) waits ORDER BY priority LIMIT 1`;

/** What a Run stopped outside its steps waits for: AI funding, or the member's agent permission. */
export function runPauseHold(run: {
  status: string;
  failureCode: string | null;
}): RunWaitingOn | null {
  if (
    run.failureCode === "execution_limit" &&
    ["paused_auth", "needs_review"].includes(run.status)
  )
    return { cause: "funding", until: null, detail: "Waiting for AI funding" };
  if (
    run.failureCode === AGENT_AUTHORIZATION_REQUIRED &&
    run.status === "paused_auth"
  )
    return {
      cause: "authorization",
      until: null,
      detail: AGENT_AUTHORIZATION_WAIT,
    };
  return null;
}

type PassObservation = RunHealth["debug"]["passes"][number];
type PassDebug = Exclude<PassObservation, { source: "step" }>;
type WorkOperation = {
  kind: string;
  state: string;
  startedAt: Date;
  completedAt: Date | null;
};

type StepDurationSample = {
  key: string;
  label: string;
  at: string;
  ms: number;
};

export function summarizeStepDurations(
  samples: readonly StepDurationSample[],
): Extract<PassObservation, { source: "step" }>[] {
  const groups = groupBy(samples, ({ key }) => key);
  return Object.entries(groups).map(([key, entries]) => {
    const ordered = entries.toSorted((a, b) => a.at.localeCompare(b.at));
    const last = ordered.at(-1)!;
    const sorted = ordered.map(({ ms }) => ms).sort((a, b) => a - b);
    const midpoint = (sorted.length - 1) / 2;
    return {
      key,
      source: "step",
      label: last.label,
      durationHistory: ordered.map(({ at, ms }) => ({ at, ms })),
      lastDurationMs: last.ms,
      p50DurationMs:
        (sorted[Math.floor(midpoint)]! + sorted[Math.ceil(midpoint)]!) / 2,
      sampleCount: ordered.length,
    };
  });
}

type RunHealthRows = {
  passes: PassObservation[];
  waitingOn: RunWaitingOn | null;
  stallReason: string | null;
};

export async function readRunHealthRows(
  db: RepositoryQueryInput,
  runId: string,
  _now: Date,
): Promise<RunHealthRows> {
  const id = sql`${runId}::uuid`;
  const facts = await repositoryQueries(db).execute<{
    waitingOn: RunWaitingOn | null;
    steps: StepDurationSample[] | null;
  }>(sql`
    WITH measured AS (
      SELECT key, label, "startedAt", "endedAt"
      FROM "RunStep"
      WHERE "runId" = ${id} AND "endedAt" >= "startedAt"
      ORDER BY "endedAt" DESC, position DESC
      LIMIT 100
    ), comparable AS (
      -- A step key is unique within a Run. Take a bounded history from
      -- the same actor, member, vendor and kind of work, never later Runs.
      -- Routine is assigned when a Run finishes.
      SELECT prior.id
      FROM "Run" anchor JOIN "Run" prior ON prior.purpose = anchor.purpose
        AND prior."ledgerPartyId" IS NOT DISTINCT FROM anchor."ledgerPartyId"
        AND prior."actorUserId" = anchor."actorUserId"
        AND prior."vendorId" IS NOT DISTINCT FROM anchor."vendorId"
        AND prior."vendorAccountId" IS NOT DISTINCT FROM anchor."vendorAccountId"
        AND prior."trigger" = anchor."trigger"
        AND (anchor."endedAt" IS NULL OR prior.routine = anchor.routine)
      WHERE anchor.id = ${id} AND ${notDeleted("anchor")} AND ${notDeleted("prior")}
        AND prior.status = ${runStatus.enum.completed}
        AND prior."endedAt" <= anchor."createdAt" AND prior.id <> anchor.id
        AND EXISTS (SELECT FROM measured)
      ORDER BY prior."endedAt" DESC NULLS LAST, prior.id
      LIMIT 11
    ), timings AS (
      SELECT * FROM measured
      UNION ALL
      SELECT m.key, m.label, s."startedAt", s."endedAt"
      FROM comparable c JOIN "RunStep" s ON s."runId" = c.id
      JOIN measured m ON m.key = s.key
      WHERE s."endedAt" >= s."startedAt" AND s."endedAt" < m."endedAt"
    )
    SELECT
      (SELECT row_to_json(w) FROM (${runWaitSql(id)}) w) AS "waitingOn",
      (SELECT json_agg(sample ORDER BY sample.at) FROM (
        SELECT s.key, s.label, ${isoText(sql`s."endedAt"`)} AS at,
          EXTRACT(epoch FROM s."endedAt" - s."startedAt") * 1000 AS ms
        FROM timings s
      ) sample) AS steps
  `);
  const row = facts.rows[0];
  return {
    // The Pass ledger was retired. Step timestamps measure elapsed step time,
    // including any pauses, and carry no lease or queue timing semantics.
    passes: summarizeStepDurations(row?.steps ?? []),
    waitingOn: row?.waitingOn ?? null,
    stallReason: null,
  };
}

function mergeExternalGateWait(
  waitingOn: RunWaitingOn | null,
  externalGate: ProviderGateState | null,
  nowMs: number,
): RunWaitingOn | null {
  if (
    !waitingOn ||
    waitingOn.until ||
    waitingOn.cause === "authorization" ||
    !externalGate?.blockedUntil
  ) {
    return waitingOn;
  }
  if (Date.parse(externalGate.blockedUntil) <= nowMs) return waitingOn;
  return {
    ...waitingOn,
    until: externalGate.blockedUntil,
    detail: externalGate.lastErrorDetail ?? waitingOn.detail,
  };
}

/** What health reads of a phase event. */
type HealthProgress = Pick<
  RunProgressEvent,
  "phase" | "currentItem" | "awaitingApproval" | "createdAt"
>;

export function buildRunHealth(
  rows: Awaited<ReturnType<typeof readRunHealthRows>>,
  input: {
    status: string;
    failureCode: string | null;
    heartbeat: Date | null;
    progress: readonly HealthProgress[];
    /** The latest recorded step page: a long step's progress between its events. */
    lastStepAt?: Date | null;
    endedAt: Date | null;
    now: Date;
    lastTool: WorkOperation | undefined;
    cost: RunHealth["cost"];
    lastWatchdogNudgeAt: string | null;
    externalGate?: ProviderGateState | null;
  },
): RunHealth {
  const { passes } = rows;
  const active = passes.filter(
    (p): p is PassDebug =>
      !("source" in p) && p.stage !== "ended" && p.stage !== "done",
  );
  const actualLease = runLease(active, input.now);
  const hold = runPauseHold(input);
  const funding = hold?.cause === "funding";
  const externalGate = input.externalGate ?? null;
  const waitingOn = mergeExternalGateWait(
    hold ?? rows.waitingOn,
    externalGate,
    input.now.getTime(),
  );
  const stallReason =
    (actualLease && !actualLease.expired) || waitingOn
      ? null
      : (rows.stallReason ??
        (active.some((p) => p.stage === "stuck") ? "Run actor failed" : null));
  const verdict = healthVerdict({
    funding,
    status: input.status,
    ended: !!input.endedAt,
    needsDecision: !!input.progress.at(-1)?.awaitingApproval,
    working: !!actualLease && !actualLease.expired,
    waitingOn,
    stallReason,
  });
  const phases = runPhases(
    input.progress,
    input.endedAt,
    verdict,
    phaseWaitCause.safeParse(waitingOn?.cause).data ?? null,
  );
  const at = Math.max(
    ...phases.map((p) => Date.parse(p.endedAt ?? p.startedAt)),
    input.lastTool?.completedAt?.getTime() ?? 0,
    input.lastStepAt?.getTime() ?? 0,
  );
  const age = (ms: number) =>
    Math.max(0, Math.floor((input.now.getTime() - ms) / 1000));
  const tool = input.lastTool;
  const ended = verdict === "ended" || (!!input.endedAt && !funding);
  const nextWakeAt =
    ended || (verdict === "held" && !waitingOn?.until) || verdict === "stalled"
      ? null
      : nextWake(active, actualLease, waitingOn);
  return {
    verdict,
    waitingOn: ended ? null : waitingOn,
    heartbeatAgeS: input.heartbeat ? age(input.heartbeat.getTime()) : null,
    lastProgressAgeS: at ? age(at) : null,
    lease: actualLease,
    nextWakeAt,
    wakeSource: nextWakeAt
      ? waitingOn?.cause === "quiet_hours"
        ? "cron"
        : actualLease && !actualLease.expired
          ? "continuation"
          : "queue"
      : null,
    lastTool: tool
      ? {
          name: tool.kind,
          outcome: tool.state,
          at: tool.startedAt.toISOString(),
          durationMs: tool.completedAt
            ? Math.max(0, tool.completedAt.getTime() - tool.startedAt.getTime())
            : null,
        }
      : null,
    cost: input.cost,
    phases,
    stallReason: verdict === "stalled" ? stallReason : null,
    lastWatchdogNudgeAt: input.lastWatchdogNudgeAt,
    externalGate: ended ? null : externalGate,
    debug: { passes },
  };
}

/**
 * When the Run next moves on its own. A working RunDO re-arms its alarm right
 * after each turn; its lease deadline is only the stall cutoff, so it is no
 * wake.
 */
function nextWake(
  active: PassDebug[],
  lease: ReturnType<typeof runLease>,
  waitingOn: RunWaitingOn | null,
): string | null {
  if (waitingOn?.until) return waitingOn.until;
  if (lease && !lease.expired) {
    const actorTurning = active.some(
      (p) =>
        p.claimToken === RUN_ACTOR_CLAIM && p.claimDeadline === lease.deadline,
    );
    return actorTurning ? null : lease.deadline;
  }
  return (
    active
      .filter((p) => p.stage === "waiting")
      .map((p) => p.availableAt)
      .filter((at): at is string => !!at)
      .sort()[0] ?? null
  );
}

function healthVerdict(facts: {
  funding: boolean;
  status: string;
  ended: boolean;
  needsDecision: boolean;
  working: boolean;
  waitingOn: RunWaitingOn | null;
  stallReason: string | null;
}): RunHealth["verdict"] {
  if (facts.funding) return "held";
  if (facts.status === "needs_review" || (!facts.ended && facts.needsDecision))
    return "needs_you";
  if (facts.ended || runStatusEnded(facts.status)) return "ended";
  if (facts.status.startsWith("paused")) return "held";
  if (facts.working) return "progressing";
  if (facts.waitingOn) return facts.waitingOn.until ? "waiting" : "held";
  return facts.stallReason ? "stalled" : "progressing";
}

function runLease(active: PassDebug[], now: Date) {
  const claimed = active
    .filter((p) => p.claimToken && p.claimDeadline)
    .sort((a, b) =>
      (b.claimDeadline ?? "").localeCompare(a.claimDeadline ?? ""),
    )[0];
  return claimed?.claimDeadline
    ? {
        executor: claimed.name,
        deadline: claimed.claimDeadline,
        expired: Date.parse(claimed.claimDeadline) <= now.getTime(),
      }
    : null;
}

function runPhases(
  progress: readonly HealthProgress[],
  endedAtDate: Date | null,
  verdict: RunHealth["verdict"],
  waitCause: PassDebug["waitCause"],
) {
  const phases: RunHealth["phases"] = progress.map((event, index) => {
    const endedAt =
      progress[index + 1]?.createdAt ?? endedAtDate?.toISOString() ?? null;
    return {
      phase: event.phase,
      label: event.currentItem ?? event.phase,
      startedAt: event.createdAt,
      endedAt,
      durationMs: endedAt
        ? Math.max(0, Date.parse(endedAt) - Date.parse(event.createdAt))
        : null,
      state: endedAt ? "ended" : verdict,
      waitCause: endedAt ? null : waitCause,
    };
  });
  phases.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  return phases;
}
