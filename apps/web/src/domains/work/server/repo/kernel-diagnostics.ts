import type { ActorContext } from "@cubby/schemas/context";
import { problemQuery } from "@cubby/schemas/entity-definitions/problems/problem-registry";
import type { ProblemKey } from "@cubby/schemas/problems";
import { runStatus } from "@cubby/schemas/run-fields";
import {
  workDiagnostics,
  type WorkDiagnosticsRecompute,
  type WorkStatus,
  type workRetryTarget,
} from "@cubby/schemas/work-status";
import { sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import { workRunVisibleTo } from "~/domains/run/server/repo/work-owners";
import {
  LIVE_DIAGNOSTIC_ROW_CAP,
  LIVE_DIAGNOSTIC_BUDGET_MS,
  loadWorkDiagnosticFacts,
  readIntegrityCount,
} from "~/domains/work/server/repo/work-diagnostic-facts";
import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import {
  boundTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  DRAIN_LAG_ERROR_MS,
  DRAIN_LAG_WARNING_MS,
  formatWait,
  SWEEP_ERROR_MS,
  SWEEP_WARNING_MS,
} from "~/server/generic/derived/repo/recompute-thresholds";
import { readDerivedQueue } from "~/server/generic/derived/repo/write-capture";
import { countReferentialLivenessViolations } from "~/server/generic/problems/repo/detectors-integrity";
import {
  clearCronProviderGate,
  getCronGateStub,
  readCronGateStatus,
} from "~/server/machinery/cron-gate/client";
import type { CronGateStatus } from "~/server/machinery/cron-gate/rpc";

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

/** Credentials are scrubbed before the diagnostic length cap. */
const errorText = (raw: string | null | undefined) =>
  raw ? raw.slice(0, ERROR_TEXT_MAX_CHARS) : null;

/**
 * A failed or auth-paused Run is Stuck until a retry successor carries it or a
 * later Run of the same purpose for the same owner completes. Funding stops
 * (`execution_limit`) resume on their own and member cancellations are done.
 */
const stuckRunWhere = (
  now: Date,
) => sql`${notDeleted("r")} AND r."retiredAt" IS NULL
  AND r.status IN (${runStatus.enum.failed}, ${runStatus.enum.dispatch_failed}, ${runStatus.enum.paused_auth})
  AND r."failureCode" IS DISTINCT FROM 'user_cancelled'
  AND r."failureCode" IS DISTINCT FROM 'execution_limit'
  AND r."updatedAt" >= ${now.toISOString()}::timestamp - ${STUCK_RUN_WINDOW}::interval
  AND NOT EXISTS (
    SELECT 1 FROM "Run" later
    WHERE ${notDeleted("later")} AND later."predecessorRunId" = r.id
  )
  AND NOT (r."ledgerPartyId" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "Run" later
    WHERE ${notDeleted("later")}
      AND later.purpose = r.purpose
      AND later."ledgerPartyId" = r."ledgerPartyId"
      AND later.status = ${runStatus.enum.completed}
      AND later."createdAt" > r."createdAt"
  ))
  AND NOT (r."ledgerPartyId" IS NULL AND EXISTS (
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

function stuckGroupsOf(
  runGroups: readonly { purpose: string; count: number }[],
  gate: CronGateStatus | null,
  nowMs: number,
): StuckGroup[] {
  return [
    ...runGroups.map(({ purpose, count }): StuckGroup => ({
      type: "pass",
      kind: purpose,
      reason: "attempt_limit",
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
      ...CAPPED_INTEGRITY.map((key) => [key, live.counts[key]] as const),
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

type RunGroup = { purpose: string; count: number };
const runGroupsSql = (source: SQL) => sql`
  coalesce((SELECT jsonb_agg(jsonb_build_object('purpose', purpose, 'count', count) ORDER BY purpose)
    FROM (SELECT r.purpose, count(*)::int AS count FROM ${source} GROUP BY r.purpose) g), '[]'::jsonb)`;
const lastCompletedRunSql = sql`
  (SELECT ${isoText(sql`max("endedAt")`)} FROM "Run" r
   WHERE ${notDeleted("r")} AND r.status = ${runStatus.enum.completed})`;

const RECOMPUTE_SEVERITY = { ok: 0, warning: 1, error: 2 } as const;
const worseRecomputeHealth = (
  a: WorkDiagnosticsRecompute["health"],
  b: WorkDiagnosticsRecompute["health"],
): WorkDiagnosticsRecompute["health"] =>
  RECOMPUTE_SEVERITY[a] >= RECOMPUTE_SEVERITY[b] ? a : b;
const ageRecomputeHealth = (
  ms: number,
  warning: number,
  error: number,
): WorkDiagnosticsRecompute["health"] =>
  ms >= error ? "error" : ms >= warning ? "warning" : "ok";

function summarizeDerivedRecompute(
  queue: Awaited<ReturnType<typeof readDerivedQueue>> | null,
  gate: CronGateStatus | null,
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
      oldestWaitingSweepAgeMs: 0,
      pendingTables: [],
      waitingSweepTargets: [],
    };
  }
  const activeSweeps = new Set((gate?.sweeps ?? []).map((sweep) => sweep.pool));
  const waitingSweepTargets = queue.sweeps.filter(
    (sweep) => !activeSweeps.has(`derived_target:${sweep.target}`),
  );
  const runningSweeps = queue.sweeps.length - waitingSweepTargets.length;
  const pendingWrites = queue.pending.reduce((sum, row) => sum + row.rows, 0);
  const oldestPendingAgeMs = Math.max(
    0,
    ...queue.pending.map((row) => Math.max(0, row.oldestAgeMs)),
  );
  const oldestWaitingSweepAgeMs = Math.max(
    0,
    ...waitingSweepTargets.map((row) => Math.max(0, row.oldestAgeMs)),
  );

  let health: WorkDiagnosticsRecompute["health"] = "ok";
  const parts: string[] = [];
  if (pendingWrites > 0) {
    health = worseRecomputeHealth(
      health,
      ageRecomputeHealth(
        oldestPendingAgeMs,
        DRAIN_LAG_WARNING_MS,
        DRAIN_LAG_ERROR_MS,
      ),
    );
    parts.push(
      `${pendingWrites} captured ${pendingWrites === 1 ? "write" : "writes"} waiting, oldest ${formatWait(oldestPendingAgeMs)}`,
    );
  }
  if (runningSweeps > 0) {
    parts.push(
      `${runningSweeps} ${runningSweeps === 1 ? "sweep" : "sweeps"} running`,
    );
  }
  if (waitingSweepTargets.length > 0) {
    health = worseRecomputeHealth(
      health,
      ageRecomputeHealth(
        oldestWaitingSweepAgeMs,
        SWEEP_WARNING_MS,
        SWEEP_ERROR_MS,
      ),
    );
    parts.push(
      `${waitingSweepTargets.length} ${waitingSweepTargets.length === 1 ? "sweep" : "sweeps"} waiting, oldest ${formatWait(oldestWaitingSweepAgeMs)}`,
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

/** Household totals contain aggregate metadata only, including for private or unlinked work. */
export async function readKernelHealth(db: Database, now: Date) {
  const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const quietUntil = quietHoursEnd(minute);
  const routineOpen = !quietUntil;
  const behindCutoff = new Date(minute.getTime() - BEHIND_MS).toISOString();
  const [row, gate] = await Promise.all([
    tryRunRead(db, async (source) => {
      const result = await repositoryQueries(source).execute<{
        runGroups: RunGroup[];
        lastFinishedAt: string | null;
        behind: boolean;
      }>(sql`SELECT
        ${runGroupsSql(sql`"Run" r WHERE ${stuckRunWhere(now)}`)} AS "runGroups",
        ${lastCompletedRunSql} AS "lastFinishedAt",
        EXISTS (SELECT 1 FROM "Run" r WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL
          AND r.status = ${runStatus.enum.running} AND (NOT r.routine OR ${routineOpen})
          AND coalesce(r."heartbeatAt", r."updatedAt") <= ${behindCutoff}::timestamp) AS behind`);
      return result.rows[0] ?? null;
    }),
    readCronGate(),
  ]);
  const stuckGroups = stuckGroupsOf(
    row?.runGroups ?? [],
    gate,
    now.getTime(),
  ).sort(byGroupKey);
  return {
    readAt: now.toISOString(),
    lastFinishedAt: lastFinished(row?.lastFinishedAt ?? null, gate),
    stuckGroups,
    behind: row?.behind ?? null,
    quietHoursActive: Boolean(quietUntil),
    quietHoursUntil: quietUntil ? quietUntil.toISOString() : null,
    stuckCount: stuckGroups.reduce((total, group) => total + group.count, 0),
    sources: { runsAvailable: row !== null, providersAvailable: gate !== null },
  };
}

/** Stuck work diagnostics: failed Runs, blocked provider gates, integrity, and derived projection lag. */
export async function readKernelDiagnostics(
  db: Database,
  viewer: ActorContext,
) {
  const now = new Date();
  const nowMs = now.getTime();
  const quietUntil = quietHoursEnd(now);
  const gateRead = readCronGate();
  const runRead = tryRunRead(db, async (source) => {
    const result = await repositoryQueries(source).execute<{
      groups: RunGroup[];
      finishedAt: string | null;
      failures: {
        shortcode: string;
        purpose: string;
        status: string;
        error: string | null;
        at: string;
      }[];
    }>(sql`
      WITH stuck_runs AS MATERIALIZED (
        SELECT r.id, r.shortcode, r.purpose, r.status, r."updatedAt",
          r."ledgerPartyId", r."vendorAccountId", r."actorUserId"
        FROM "Run" r WHERE ${stuckRunWhere(now)}
      ), visible AS (
        SELECT r.id, r.shortcode, r.purpose, r.status, r."updatedAt"
        FROM stuck_runs r WHERE ${workRunVisibleTo(sql`r`, viewer.userId)}
        ORDER BY r."updatedAt" LIMIT 100
      )
      SELECT ${runGroupsSql(sql`stuck_runs r`)} AS groups,
        ${lastCompletedRunSql} AS "finishedAt",
        coalesce((SELECT jsonb_agg(jsonb_build_object(
          'shortcode', v.shortcode, 'purpose', v.purpose, 'status', v.status,
          'error', coalesce(r."dispatchError", r."failureCode"),
          'at', ${isoText(sql`v."updatedAt"`)}
        ) ORDER BY v."updatedAt")
        FROM visible v JOIN "Run" r ON r.id = v.id), '[]'::jsonb) AS failures`);
    return result.rows[0] ?? null;
  });

  // Keep one pooled connection available for the Run read. When already inside
  // a transaction, wait for its savepoint to release before integrity starts.
  if (boundTransaction(db)) await runRead;
  const derivedRead = tryRunRead(db, (source) => readDerivedQueue(source));
  if (boundTransaction(db)) await derivedRead;
  const [runs, gate, integrity, derivedQueue] = await Promise.all([
    runRead,
    gateRead,
    readIntegrityGroups(db, nowMs + LIVE_DIAGNOSTIC_BUDGET_MS),
    derivedRead,
  ]);

  const runFailures = (runs?.failures ?? []).map((row): Failure => ({
    target: { type: "pass", kind: row.purpose, key: row.shortcode },
    kind: row.purpose,
    reason: "attempt_limit",
    record: { entity: "run", id: row.shortcode },
    label: `${row.purpose.replaceAll("_", " ")} run`,
    unknown: false,
    failureClass: null,
    error:
      errorText(row.error) ??
      (row.status === runStatus.enum.paused_auth
        ? "Authorization required"
        : "Run failed"),
    at: row.at,
  }));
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
    failureClass: null,
    error:
      entry.status === "funding"
        ? `Waiting for AI funding until ${new Date(entry.blockedUntilMs ?? nowMs).toISOString()}`
        : `Rate limited (streak ${entry.streak}) until ${new Date(entry.blockedUntilMs ?? nowMs).toISOString()}`,
    at: new Date(entry.updatedAtMs).toISOString(),
  }));

  return workDiagnostics.parse({
    observedAt: now.toISOString(),
    quietHoursActive: Boolean(quietUntil),
    quietHoursUntil: quietUntil ? quietUntil.toISOString() : null,
    sources: {
      runsAvailable: runs !== null,
      providersAvailable: gate !== null,
      unavailableIntegrityChecks: integrity.unavailable,
    },
    derivedRecompute: summarizeDerivedRecompute(derivedQueue, gate),
    groups: [
      ...stuckGroupsOf(runs?.groups ?? [], gate, nowMs),
      ...integrity.groups,
    ].sort(byGroupKey),
    writeGate: {
      observedAt: now.toISOString(),
      waiting: 0,
      longestCurrentWaitMs: null,
      holderTransactionAgeMs: null,
      refusalCount: null,
      retainedRefusalCount: 0,
    },
    lastFinishedAt: lastFinished(runs?.finishedAt ?? null, gate),
    failures: [...runFailures, ...gateFailures]
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .slice(0, 100),
    retainedWriteFailures: [],
  });
}

/**
 * A member retry clears a blocked provider gate so its next call is admitted.
 * Failed Runs retry through the Run's own retry action, and Asks no longer exist.
 */
export async function retryKernelWork(
  _db: Database,
  target: z.infer<typeof workRetryTarget>,
  _actor: ActorContext,
): Promise<{ retried: boolean }> {
  if (target.type !== "pass" || !target.kind.startsWith(PROVIDER_KIND)) {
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
