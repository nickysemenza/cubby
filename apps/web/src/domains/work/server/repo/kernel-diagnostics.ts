import type { ActorContext } from "@cubby/schemas/context";
import { problemQuery } from "@cubby/schemas/entity-definitions/problems/problem-registry";
import type { ProblemKey } from "@cubby/schemas/problems";
import { agentFailureCode } from "@cubby/schemas/purchase-agent-services";
import { runStatus } from "@cubby/schemas/run-fields";
import {
  projectionFreshness,
  workDiagnostics,
  workFailureReason,
  type ProjectionFreshness,
  type WorkDiagnosticsRecompute,
  type WorkStatus,
  type workRetryTarget,
} from "@cubby/schemas/work-status";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { workflowRunControlledBy } from "~/domains/run/server/repo/control-scope";
import { runStalledSql } from "~/domains/run/server/repo/run-rollup";
import { PASS_MEMBER_KEY } from "~/domains/run/server/repo/run-timing";
import { workRunVisibleTo } from "~/domains/run/server/repo/work-owners";
import {
  LIVE_DIAGNOSTIC_ROW_CAP,
  LIVE_DIAGNOSTIC_BUDGET_MS,
  loadWorkDiagnosticFacts,
  readIntegrityCount,
} from "~/domains/work/server/repo/work-diagnostic-facts";
import { quietHoursEnd } from "~/lib/household-date";
import { getTelemetryDataset } from "~/server/cf-env";
import type { Database } from "~/server/db/database";
import {
  boundTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  MONEY_LOCK_KEY,
  repositoryQueries,
} from "~/server/db/repository-access.boundary";
import {
  countFailedDerivedJobs,
  DRAIN_LAG_ERROR_MS,
  evaluateFreshnessHealth,
  evaluateSweepFreshnessHealth,
  formatWait,
  pendingTableFreshnessLane,
} from "~/server/generic/derived/repo/recompute-thresholds";
import { readDerivedQueue } from "~/server/generic/derived/repo/write-capture";
import { countReferentialLivenessViolations } from "~/server/generic/problems/repo/detectors-integrity";
import {
  clearCronProviderGate,
  getCronGateStub,
  readCronGateStatus,
} from "~/server/machinery/cron-gate/client";
import type { CronGateStatus } from "~/server/machinery/cron-gate/rpc";
import { readExecutionMetrics } from "~/server/observability/execution-metrics";
import { readLiveWithNightSnapshot } from "~/server/observability/snapshot-cache";

import { readCronGate } from "./read-cron-gate";

type StuckGroup = WorkStatus["stuckGroups"][number];
type Failure = z.infer<typeof workDiagnostics>["failures"][number];

const PROVIDER_KIND = "provider:";
const STUCK_RUN_WINDOW = "7 days";
const BEHIND_MS = 5 * 60_000;
const ERROR_TEXT_MAX_CHARS = 16 * 1024;

/** A `timestamp` as ISO text with `Z`; raw driver strings carry no zone. */
const isoText = (expression: SQL): SQL =>
  sql`to_char(${expression}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** Return the stored diagnostic text verbatim up to the response cap. */
export const errorText = (raw: string | null | undefined) =>
  raw ? raw.slice(0, ERROR_TEXT_MAX_CHARS) : null;

/**
 * A failed, auth-paused, or genuinely stalled `running` Run is Stuck until a
 * retry successor carries it (or, for ended/paused Runs, a later Run of the
 * same purpose for the same owner completes). Funding stops (`execution_limit`)
 * resume on their own and member cancellations are done.
 */
export const stuckRunWhere = (
  now: Date,
) => sql`${notDeleted("r")} AND r."retiredAt" IS NULL
  AND (
    (
      r.status IN (${runStatus.enum.failed}, ${runStatus.enum.dispatch_failed}, ${runStatus.enum.paused_auth})
      AND r."failureCode" IS DISTINCT FROM 'user_cancelled'
      AND r."failureCode" IS DISTINCT FROM 'execution_limit'
      AND r."updatedAt" >= ${now.toISOString()}::timestamp - ${STUCK_RUN_WINDOW}::interval
    )
    OR ${runStalledSql({ now, alias: "r" })}
  )
  AND NOT EXISTS (
    SELECT 1 FROM "Run" later
    WHERE ${notDeleted("later")} AND later."predecessorRunId" = r.id
  )
  AND NOT (r.status <> ${runStatus.enum.running} AND r."ledgerPartyId" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "Run" later
    WHERE ${notDeleted("later")}
      AND later.purpose = r.purpose
      AND later."ledgerPartyId" = r."ledgerPartyId"
      AND later.status = ${runStatus.enum.completed}
      AND later."createdAt" > r."createdAt"
  ))
  AND NOT (r.status <> ${runStatus.enum.running} AND r."ledgerPartyId" IS NULL AND EXISTS (
    SELECT 1 FROM "Run" later
    WHERE ${notDeleted("later")}
      AND later.purpose = r.purpose
      AND later."ledgerPartyId" IS NULL
      AND later.status = ${runStatus.enum.completed}
      AND later."createdAt" > r."createdAt"
  ))`;

function blockedGates(gate: CronGateStatus | null, nowMs: number) {
  return (gate?.gates ?? []).filter(
    (entry) =>
      entry.status !== "open" &&
      entry.blockedUntilMs !== null &&
      entry.blockedUntilMs > nowMs,
  );
}

type RunGroup = {
  purpose: string;
  reason: StuckGroup["reason"];
  count: number;
};

function stuckGroupsOf(
  runGroups: readonly RunGroup[],
  gate: CronGateStatus | null,
  nowMs: number,
): StuckGroup[] {
  return [
    ...runGroups.map(({ purpose, reason, count }): StuckGroup => ({
      type: "pass",
      kind: purpose,
      reason,
      count,
    })),
    ...blockedGates(gate, nowMs).map((entry): StuckGroup => ({
      type: "pass",
      kind: `${PROVIDER_KIND}${entry.provider}`,
      reason: "provider_blocked",
      count: 1,
    })),
  ];
}

const byGroupKey = (a: StuckGroup, b: StuckGroup) =>
  a.type.localeCompare(b.type) ||
  a.kind.localeCompare(b.kind) ||
  a.reason.localeCompare(b.reason);

function lastFinished(
  runFinishedAt: string | null,
  gate: CronGateStatus | null,
): string | null {
  const candidates = [
    runFinishedAt ? Date.parse(runFinishedAt) : null,
    ...(gate?.jobs ?? []).map((job) =>
      job.lastStatus === "ok" ? job.lastFinishedAtMs : null,
    ),
  ].filter((ms): ms is number => ms !== null && Number.isFinite(ms));
  return candidates.length
    ? new Date(Math.max(...candidates)).toISOString()
    : null;
}

const CAPPED_INTEGRITY = [
  "cancellationConservationViolations",
  "duplicateSettledMoney",
] as const satisfies readonly ProblemKey[];

const integrityKind = (key: ProblemKey) => {
  const source = problemQuery(key)?.source;
  return source?.kind === "derived" ? source.diagnostic : key;
};

/** Run these one at a time, including when the caller holds a single client. */
async function readIntegrityGroups(db: Database, deadline: number) {
  const live = await loadWorkDiagnosticFacts(db, deadline);
  const references = await readIntegrityCount(
    db,
    Math.min(1_000, deadline - Date.now()),
    countReferentialLivenessViolations,
  );
  const counts: readonly (readonly [ProblemKey, number | null | undefined])[] =
    [
      ...CAPPED_INTEGRITY.map((key) => [key, live[key]] as const),
      ["referentialLivenessViolations", references],
    ];
  const groups: StuckGroup[] = [];
  const unavailable: string[] = [];
  for (const [key, count] of counts) {
    const kind = integrityKind(key);
    if (count == null) unavailable.push(kind);
    else if (count > 0)
      groups.push({
        type: "integrity",
        kind,
        reason: "integrity_violation",
        count,
        countAtLeast:
          key !== "referentialLivenessViolations" &&
          count === LIVE_DIAGNOSTIC_ROW_CAP,
      });
  }
  return { groups, unavailable };
}

/** A failed optional Run read can leave provider status available. */
async function tryRunRead<T>(
  db: Database,
  read: (source: Database) => Promise<T>,
): Promise<T | null> {
  try {
    return await (boundTransaction(db)
      ? withTransactionDatabase(db, read)
      : read(db));
  } catch {
    return null;
  }
}

const runReasonSql = (alias: SQL) => sql`
  CASE
    WHEN ${alias}.status = ${runStatus.enum.paused_auth} THEN ${workFailureReason.enum.auth_required}
    WHEN ${alias}.status = ${runStatus.enum.running} THEN ${workFailureReason.enum.unknown_outcome}
    WHEN ${alias}."failureCode" IN ('uncertain_publication', ${workFailureReason.enum.unknown_outcome}) THEN ${workFailureReason.enum.unknown_outcome}
    WHEN ${alias}."failureCode" = ${agentFailureCode.enum.coordinator_retry_exhausted} THEN ${workFailureReason.enum.attempt_limit}
    ELSE ${workFailureReason.enum.run_failed}
  END`;

const householdRunGroupsSql = (source: SQL) => sql`
  coalesce((SELECT jsonb_agg(jsonb_build_object('purpose', purpose, 'count', count) ORDER BY purpose)
    FROM (SELECT r.purpose, count(*)::int AS count FROM ${source} GROUP BY r.purpose) g), '[]'::jsonb)`;

const runGroupsSql = (source: SQL) => sql`
  coalesce((SELECT jsonb_agg(jsonb_build_object('purpose', purpose, 'reason', reason, 'count', count) ORDER BY purpose, reason)
    FROM (SELECT r.purpose, r.reason, count(*)::int AS count FROM ${source} GROUP BY 1, 2) g), '[]'::jsonb)`;
const lastCompletedRunSql = sql`
  (SELECT ${isoText(sql`max("endedAt")`)} FROM "Run" r
   WHERE ${notDeleted("r")} AND r.status = ${runStatus.enum.completed})`;

const RECOMPUTE_SEVERITY = { ok: 0, warning: 1, error: 2 } as const;
const worseRecomputeHealth = (
  a: WorkDiagnosticsRecompute["health"],
  b: WorkDiagnosticsRecompute["health"],
): WorkDiagnosticsRecompute["health"] =>
  RECOMPUTE_SEVERITY[a] >= RECOMPUTE_SEVERITY[b] ? a : b;

export function summarizeDerivedRecompute(
  queue: Awaited<ReturnType<typeof readDerivedQueue>> | null,
  gate: CronGateStatus | null,
  knownFailures: number | null = 0,
): WorkDiagnosticsRecompute {
  if (!queue) {
    return {
      available: false,
      health: "warning",
      summary: "Derived recompute queue unavailable",
      draining: false,
      pendingWrites: 0,
      oldestPendingAgeMs: 0,
      runningSweeps: 0,
      waitingSweeps: 0,
      queuedSweeps: 0,
      sweepsKnown: gate !== null,
      oldestWaitingSweepAgeMs: 0,
      pendingTables: [],
      waitingSweepTargets: [],
    };
  }
  const sweepsKnown = gate !== null;
  const queuedSweeps = queue.sweeps.length;
  const activeSweeps = new Set((gate?.sweeps ?? []).map((sweep) => sweep.pool));
  const waitingSweepTargets = sweepsKnown
    ? queue.sweeps.filter(
        (sweep) => !activeSweeps.has(`derived_target:${sweep.target}`),
      )
    : [];
  const runningSweeps = sweepsKnown
    ? queue.sweeps.length - waitingSweepTargets.length
    : 0;
  const pendingWrites = queue.pending.reduce((sum, row) => sum + row.rows, 0);
  const oldestPendingAgeMs = Math.max(
    0,
    ...queue.pending.map((row) => row.oldestAgeMs),
  );
  const oldestWaitingSweepAgeMs = Math.max(
    0,
    ...waitingSweepTargets.map((row) => row.oldestAgeMs),
  );

  let health: WorkDiagnosticsRecompute["health"] = "ok";
  const parts: string[] = [];
  if (pendingWrites > 0) {
    for (const row of queue.pending) {
      health = worseRecomputeHealth(
        health,
        evaluateFreshnessHealth({
          oldestAgeMs: row.oldestAgeMs,
          lane: pendingTableFreshnessLane(row.table),
          errorMs: DRAIN_LAG_ERROR_MS,
        }),
      );
    }
    parts.push(
      `${pendingWrites} captured ${pendingWrites === 1 ? "write" : "writes"} waiting, oldest ${formatWait(oldestPendingAgeMs)}`,
    );
  }
  for (const sweep of queue.sweeps) {
    const running =
      sweepsKnown && activeSweeps.has(`derived_target:${sweep.target}`);
    health = worseRecomputeHealth(
      health,
      evaluateSweepFreshnessHealth({
        target: sweep.target,
        oldestAgeMs: sweep.oldestAgeMs,
        running,
      }),
    );
  }
  if (!sweepsKnown && queuedSweeps > 0) {
    parts.push(
      `${queuedSweeps} ${queuedSweeps === 1 ? "sweep" : "sweeps"} queued (live sweep activity unavailable)`,
    );
  } else {
    if (runningSweeps > 0) {
      parts.push(
        `${runningSweeps} ${runningSweeps === 1 ? "sweep" : "sweeps"} running`,
      );
    }
    if (waitingSweepTargets.length > 0) {
      parts.push(
        `${waitingSweepTargets.length} ${waitingSweepTargets.length === 1 ? "sweep" : "sweeps"} waiting, oldest ${formatWait(oldestWaitingSweepAgeMs)}`,
      );
    }
  }
  const failedDerivedJobs = countFailedDerivedJobs(gate?.jobs);
  if (failedDerivedJobs > 0) {
    health = worseRecomputeHealth(health, "warning");
    parts.push(
      `${failedDerivedJobs} derived ${failedDerivedJobs === 1 ? "job" : "jobs"} failed`,
    );
  }
  if (knownFailures === null) {
    health = worseRecomputeHealth(health, "warning");
    parts.push("Drain failure telemetry unavailable");
  } else if (knownFailures > 0) {
    health = worseRecomputeHealth(health, "warning");
    parts.push(
      `${knownFailures} drain ${knownFailures === 1 ? "failure" : "failures"} recorded`,
    );
  }
  if (!parts.length) parts.push("Caught up");

  return {
    available: true,
    health,
    summary: parts.join(" · "),
    draining: queue.draining,
    pendingWrites,
    oldestPendingAgeMs,
    runningSweeps,
    waitingSweeps: waitingSweepTargets.length,
    queuedSweeps,
    sweepsKnown,
    oldestWaitingSweepAgeMs,
    pendingTables: queue.pending.slice(0, 20).map((row) => ({
      table: row.table,
      rows: row.rows,
      oldestAgeMs: Math.max(0, row.oldestAgeMs),
    })),
    waitingSweepTargets: waitingSweepTargets.slice(0, 20).map((row) => ({
      target: row.target,
      requests: row.requests,
      oldestAgeMs: Math.max(0, row.oldestAgeMs),
    })),
  };
}

/** Read known derived drain / sweep / rebuild failures from telemetry when bound; null when unavailable. */
async function readKnownDerivedFailures(now?: Date): Promise<number | null> {
  if (!getTelemetryDataset()) return null;
  try {
    const metrics = await readExecutionMetrics(now);
    const drainFailures = metrics.derivedDrains?.failures ?? 0;
    const passFailures = metrics.passes
      .filter((pass) => pass.name.startsWith("derived."))
      .reduce((sum, pass) => sum + pass.errors, 0);
    return drainFailures + passFailures;
  } catch {
    return null;
  }
}

/**
 * Lightweight, strictly read-only derived projection freshness snapshot for
 * Quality Lineage. Checks quiet hours BEFORE touching Neon or CronGate.
 */
export async function readProjectionFreshness(
  db: Database,
  now = new Date(),
): Promise<ProjectionFreshness> {
  const quietUntil = quietHoursEnd(now);
  if (quietUntil) {
    return projectionFreshness.parse({
      observedAt: now.toISOString(),
      skippedQuietHours: true,
      quietHoursUntil: quietUntil.toISOString(),
      recompute: null,
    });
  }
  const [queue, gate, knownFailures] = await Promise.all([
    tryRunRead(db, (source) => readDerivedQueue(source)),
    readCronGate(),
    readKnownDerivedFailures(now),
  ]);
  return projectionFreshness.parse({
    observedAt: now.toISOString(),
    skippedQuietHours: false,
    quietHoursUntil: null,
    recompute: summarizeDerivedRecompute(queue, gate, knownFailures),
  });
}

export const kernelRunHealthSchema = z.object({
  runGroups: z.array(
    z.object({
      purpose: z.string(),
      count: z.number().int().nonnegative(),
    }),
  ),
  lastFinishedAt: z.iso.datetime().nullable(),
  oldestImmediateHeartbeatAt: z.iso.datetime().nullable(),
  oldestRoutineHeartbeatAt: z.iso.datetime().nullable(),
  activeCount: z.number().int().nonnegative(),
});
type KernelRunHealth = z.infer<typeof kernelRunHealthSchema>;

/** Database-backed aggregate Run health for sidebar status; metadata only. */
export async function readKernelRunHealth(
  db: Database,
  now: Date,
): Promise<KernelRunHealth | null> {
  return tryRunRead(db, async (source) => {
    const result = await repositoryQueries(source).execute<KernelRunHealth>(
      sql`SELECT
        ${householdRunGroupsSql(sql`"Run" r WHERE ${stuckRunWhere(now)}`)} AS "runGroups",
        ${lastCompletedRunSql} AS "lastFinishedAt",
        (SELECT ${isoText(sql`min(coalesce(r."heartbeatAt", r."updatedAt"))`)}
         FROM "Run" r WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL
          AND r.status = ${runStatus.enum.running}
          AND (NOT r.routine OR r.progress->>${PASS_MEMBER_KEY} IS NOT NULL)) AS "oldestImmediateHeartbeatAt",
        (SELECT ${isoText(sql`min(coalesce(r."heartbeatAt", r."updatedAt"))`)}
         FROM "Run" r WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL
          AND r.status = ${runStatus.enum.running}
          AND r.routine AND r.progress->>${PASS_MEMBER_KEY} IS NULL) AS "oldestRoutineHeartbeatAt",
        (SELECT count(*)::int FROM "Run" r WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL
          AND r.status = ${runStatus.enum.running}) AS "activeCount"`,
    );
    return result.rows[0] ?? null;
  });
}

/** Combine cached or live Run health with live CronGate and clock state. */
export function composeKernelHealth(
  row: KernelRunHealth | null,
  gate: CronGateStatus | null,
  now: Date,
  observedAt: string = now.toISOString(),
) {
  const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const quietUntil = quietHoursEnd(minute);
  const routineOpen = !quietUntil;
  const behindCutoffMs = minute.getTime() - BEHIND_MS;
  const isBehind = (iso: string | null | undefined) => {
    if (!iso) return false;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && ms <= behindCutoffMs;
  };
  const behind =
    row === null
      ? null
      : isBehind(row.oldestImmediateHeartbeatAt) ||
        (routineOpen && isBehind(row.oldestRoutineHeartbeatAt));
  const stuckGroups = stuckGroupsOf(
    (row?.runGroups ?? []).map((group) => ({
      purpose: group.purpose,
      reason: workFailureReason.enum.attempt_limit,
      count: group.count,
    })),
    gate,
    now.getTime(),
  ).sort(byGroupKey);
  return {
    readAt: observedAt,
    lastFinishedAt: lastFinished(row?.lastFinishedAt ?? null, gate),
    stuckGroups,
    behind,
    activeCount: row?.activeCount,
    quietHoursActive: Boolean(quietUntil),
    quietHoursUntil: quietUntil ? quietUntil.toISOString() : null,
    stuckCount: stuckGroups.reduce((total, group) => total + group.count, 0),
    sources: { runsAvailable: row !== null, providersAvailable: gate !== null },
  };
}

/** Household totals contain aggregate metadata only, including for private or unlinked work. */
export async function readKernelHealth(db: Database, now: Date) {
  const [row, gate] = await Promise.all([
    readKernelRunHealth(db, now),
    readCronGate(),
  ]);
  return composeKernelHealth(row, gate, now);
}

const ALL_INTEGRITY_KINDS = [
  ...CAPPED_INTEGRITY.map(integrityKind),
  integrityKind("referentialLivenessViolations"),
] as const;

const diagnosticsRunRowSchema = z.object({
  groups: z.array(
    z.object({
      purpose: z.string(),
      reason: workFailureReason,
      count: z.number().int().nonnegative(),
    }),
  ),
  otherMemberStuckWork: z.boolean(),
  finishedAt: z.iso.datetime().nullable(),
  writeGate: z.object({
    waiting: z.number().int().nonnegative(),
    longestCurrentWaitMs: z.number().int().nonnegative().nullable(),
    holderTransactionAgeMs: z.number().int().nonnegative().nullable(),
  }),
  failures: z.array(
    z.object({
      shortcode: z.string(),
      purpose: z.string(),
      status: z.string(),
      failureCode: z.string().nullable(),
      reason: workFailureReason,
      error: z.string().nullable(),
      controlledByViewer: z.boolean().nullable(),
      at: z.iso.datetime(),
    }),
  ),
});

const kernelDiagnosticsDbSnapshotSchema = z.object({
  runs: diagnosticsRunRowSchema.nullable(),
  integrity: z.object({
    groups: z.array(
      z.object({
        type: z.enum(["scope", "ask", "pass", "integrity"]),
        kind: z.string(),
        reason: workFailureReason,
        count: z.number().int().positive(),
        countAtLeast: z.boolean().optional(),
      }),
    ),
    unavailable: z.array(z.string()),
  }),
  derivedQueue: z
    .object({
      draining: z.boolean(),
      pending: z.array(
        z.object({
          table: z.string(),
          rows: z.number().int().nonnegative(),
          oldestAgeMs: z.number(),
        }),
      ),
      sweeps: z.array(
        z.object({
          target: z.string(),
          requests: z.number().int().nonnegative(),
          oldestAgeMs: z.number(),
        }),
      ),
    })
    .nullable(),
});
type KernelDiagnosticsDbSnapshot = z.infer<
  typeof kernelDiagnosticsDbSnapshotSchema
>;

async function loadKernelDiagnosticsDbInputs(
  db: Database,
  viewer: ActorContext,
  now: Date,
): Promise<KernelDiagnosticsDbSnapshot> {
  const nowMs = now.getTime();
  const runRead = tryRunRead(db, async (source) => {
    const result = await repositoryQueries(source).execute<
      z.infer<typeof diagnosticsRunRowSchema>
    >(sql`
      WITH stuck_runs AS MATERIALIZED (
        SELECT r.id, r.shortcode, r.purpose, r.status, r."failureCode", r."updatedAt",
          r."ledgerPartyId", r."vendorAccountId", r."actorUserId"
        FROM "Run" r WHERE ${stuckRunWhere(now)}
      ), visible_runs AS MATERIALIZED (
        SELECT r.id, r.shortcode, r.purpose, r.status, r."failureCode",
          ${runReasonSql(sql`r`)} AS reason, r."updatedAt"
        FROM stuck_runs r WHERE ${workRunVisibleTo(sql`r`, viewer.userId)}
      ), visible_sample AS (
        SELECT id, shortcode, purpose, status, "failureCode", reason, "updatedAt"
        FROM visible_runs
        ORDER BY "updatedAt" LIMIT 100
      )
      SELECT ${runGroupsSql(sql`visible_runs r`)} AS groups,
        EXISTS (
          SELECT 1 FROM stuck_runs r
          WHERE NOT (${workRunVisibleTo(sql`r`, viewer.userId)})
        ) AS "otherMemberStuckWork",
        ${lastCompletedRunSql} AS "finishedAt",
        (SELECT jsonb_build_object(
          'waiting', count(*) FILTER (WHERE NOT l.granted)::int,
          'longestCurrentWaitMs', (max(least(2147483647, greatest(0, floor(extract(epoch FROM (clock_timestamp() - coalesce(a.state_change, a.query_start))) * 1000)))) FILTER (WHERE NOT l.granted))::int,
          'holderTransactionAgeMs', (max(least(2147483647, greatest(0, floor(extract(epoch FROM (clock_timestamp() - a.xact_start)) * 1000)))) FILTER (WHERE l.granted))::int
        )
        FROM pg_locks l
        LEFT JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND l.locktype = 'advisory'
          AND l.objsubid = 1
          AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtext(${MONEY_LOCK_KEY})::bigint
        ) AS "writeGate",
        coalesce((SELECT jsonb_agg(jsonb_build_object(
          'shortcode', v.shortcode,
          'purpose', v.purpose,
          'status', v.status,
          'failureCode', v."failureCode",
          'reason', v.reason,
          'error', r."dispatchError",
          'controlledByViewer', coalesce(${workflowRunControlledBy(sql`r."actorUserId"`, sql`party."userId"`, viewer.userId)}, false),
          'at', ${isoText(sql`v."updatedAt"`)}
        ) ORDER BY v."updatedAt")
        FROM visible_sample v JOIN "Run" r ON r.id = v.id
        LEFT JOIN "LedgerParty" party ON party.id = r."ledgerPartyId" AND ${notDeleted("party")}), '[]'::jsonb) AS failures`);
    return result.rows[0] ?? null;
  });

  // Keep one pooled connection available for the Run read. When already inside
  // a transaction, wait for its savepoint to release before integrity starts.
  if (boundTransaction(db)) await runRead;
  const derivedRead = tryRunRead(db, (source) => readDerivedQueue(source));
  if (boundTransaction(db)) await derivedRead;
  const [runs, integrity, derivedQueue] = await Promise.all([
    runRead,
    readIntegrityGroups(db, nowMs + LIVE_DIAGNOSTIC_BUDGET_MS),
    derivedRead,
  ]);
  return { runs, integrity, derivedQueue };
}

function projectKernelDiagnostics(
  dbInputs: KernelDiagnosticsDbSnapshot | null,
  gate: CronGateStatus | null,
  knownDerivedFailures: number | null,
  now: Date,
  observedAt: string = now.toISOString(),
) {
  const nowMs = now.getTime();
  const quietUntil = quietHoursEnd(now);
  const runs = dbInputs?.runs ?? null;
  const integrity = dbInputs?.integrity ?? {
    groups: [],
    unavailable: [...ALL_INTEGRITY_KINDS],
  };
  const derivedQueue = dbInputs?.derivedQueue ?? null;

  const runFailures = (runs?.failures ?? []).map((row): Failure => {
    const failureClass =
      row.failureCode ??
      (row.status === runStatus.enum.paused_auth
        ? "auth_required"
        : row.status === runStatus.enum.running
          ? "stalled_running"
          : row.status === runStatus.enum.dispatch_failed
            ? "dispatch_failed"
            : null);
    return {
      target: { type: "pass", kind: row.purpose, key: row.shortcode },
      kind: row.purpose,
      reason: row.reason,
      record: { entity: "run", id: row.shortcode },
      label: `${row.purpose.replaceAll("_", " ")} run`,
      unknown: row.reason === "unknown_outcome",
      failureClass,
      controlledByViewer: row.controlledByViewer === true,
      error:
        errorText(row.error) ??
        (row.status === runStatus.enum.paused_auth
          ? "Authorization required"
          : row.status === runStatus.enum.running
            ? "Run stalled while running (no recent heartbeat)"
            : row.failureCode
              ? `Run failed (${row.failureCode.replaceAll("_", " ")})`
              : "Run failed (no diagnostic recorded)"),
      at: row.at,
    };
  });
  const gateFailures = blockedGates(gate, nowMs).map((entry): Failure => ({
    target: {
      type: "pass",
      kind: `${PROVIDER_KIND}${entry.provider}`,
      key: entry.provider,
    },
    kind: `${PROVIDER_KIND}${entry.provider}`,
    reason: "provider_blocked",
    record: null,
    label: `${entry.provider} provider`,
    unknown: false,
    failureClass: entry.status === "funding" ? "funding_wait" : "rate_limited",
    error:
      entry.status === "funding"
        ? `Waiting for AI funding until ${new Date(entry.blockedUntilMs ?? nowMs).toISOString()}`
        : `Rate limited (streak ${entry.streak}) until ${new Date(entry.blockedUntilMs ?? nowMs).toISOString()}`,
    at: new Date(entry.updatedAtMs).toISOString(),
  }));

  // `visible_sample` already orders by `updatedAt` and caps Run failures at 100
  // independently of blocked provider gate rows.
  const sortedGateFailures = [...gateFailures].sort(
    (a, b) => Date.parse(a.at) - Date.parse(b.at),
  );

  return workDiagnostics.parse({
    observedAt,
    quietHoursActive: Boolean(quietUntil),
    quietHoursUntil: quietUntil ? quietUntil.toISOString() : null,
    sources: {
      runsAvailable: runs !== null,
      providersAvailable: gate !== null,
      unavailableIntegrityChecks: integrity.unavailable,
    },
    derivedRecompute: summarizeDerivedRecompute(
      derivedQueue,
      gate,
      knownDerivedFailures,
    ),
    otherMemberStuckWork: runs?.otherMemberStuckWork ?? false,
    groups: [
      ...stuckGroupsOf(runs?.groups ?? [], gate, nowMs),
      ...integrity.groups,
    ].sort(byGroupKey),
    writeGate: {
      observedAt,
      waiting: runs?.writeGate.waiting ?? 0,
      longestCurrentWaitMs: runs?.writeGate.longestCurrentWaitMs ?? null,
      holderTransactionAgeMs: runs?.writeGate.holderTransactionAgeMs ?? null,
      refusalCount: null,
      retainedRefusalCount: 0,
    },
    lastFinishedAt: lastFinished(runs?.finishedAt ?? null, gate),
    failures: [...sortedGateFailures, ...runFailures],
    retainedWriteFailures: [],
  });
}

/** Live stuck work diagnostics: failed Runs, stalled running Runs, blocked provider gates, integrity, and derived projection lag. */
export async function readKernelDiagnostics(
  db: Database,
  viewer: ActorContext,
  now = new Date(),
) {
  const [dbInputs, gate, knownDerivedFailures] = await Promise.all([
    loadKernelDiagnosticsDbInputs(db, viewer, now),
    readCronGate(),
    readKnownDerivedFailures(now),
  ]);
  return projectKernelDiagnostics(dbInputs, gate, knownDerivedFailures, now);
}

/**
 * Quiet-hours-safe diagnostics read. Computes live by day (refreshing the
 * viewer-scoped Durable Object copy when stale) and serves retained DB inputs
 * merged with live CronGate and clock state at night without touching Postgres.
 */
export async function readKernelDiagnosticsSnapshot(
  db: Database,
  viewer: ActorContext,
  now = new Date(),
) {
  const [gate, knownDerivedFailures, snapshot] = await Promise.all([
    readCronGate(),
    readKnownDerivedFailures(now),
    readLiveWithNightSnapshot(
      `kernel-diagnostics:${viewer.userId}`,
      kernelDiagnosticsDbSnapshotSchema,
      () => loadKernelDiagnosticsDbInputs(db, viewer, now),
    ),
  ]);
  const observedAt = snapshot.meta.fromCache
    ? (snapshot.meta.computedAt ?? now.toISOString())
    : now.toISOString();
  return projectKernelDiagnostics(
    snapshot.data,
    gate,
    knownDerivedFailures,
    now,
    observedAt,
  );
}

/**
 * A member retry clears a blocked provider gate so its next call is admitted.
 * Failed Runs retry through the Run's own retry action, and Asks no longer exist.
 */
export async function retryKernelWork(
  target: z.infer<typeof workRetryTarget>,
): Promise<{ retried: boolean }> {
  if (
    target.type !== "pass" ||
    target.kind !== `${PROVIDER_KIND}${target.key}`
  ) {
    return { retried: false };
  }
  const stub = getCronGateStub();
  const gate = await readCronGateStatus(stub);
  const blocked = blockedGates(gate, Date.now()).some(
    (entry) => entry.provider === target.key,
  );
  if (!blocked) return { retried: false };
  await clearCronProviderGate(stub, target.key);
  return { retried: true };
}
