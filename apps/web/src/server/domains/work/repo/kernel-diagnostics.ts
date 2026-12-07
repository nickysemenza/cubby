import type { ActorContext } from "@cubby/schemas/context";
import { problemQuery } from "@cubby/schemas/entity-definitions/problems/problem-registry";
import type { ProblemKey } from "@cubby/schemas/problems";
import { HOUSEHOLD_PROJECT_SHORTCODE } from "@cubby/schemas/project-fields";
import {
  workDiagnostics,
  type WorkStatus,
  type workRetryTarget,
} from "@cubby/schemas/work-status";
import { sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { declaredStoredSourceSql } from "~/server/db/derived-source-sql";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { loadWorkDiagnosticFacts } from "~/server/domains/work/repo/work-diagnostic-facts";
import { isStatementTimeout } from "~/server/errors/db-errors";
import { countReferentialLivenessViolations } from "~/server/generic/problems/repo/detectors-integrity";
import { decide } from "~/server/kernel/api";
import {
  askRecoveryPolicies,
  type AskRecoveryPolicies,
  askRejectedSql,
  settledWithoutAnswerSql,
} from "~/server/kernel/ask-rejection";
import {
  askRoutineSql,
  runnerAsk,
  runnerAskKinds,
  MAX_SCOPE_ATTEMPTS,
  exhaustionWaitCause,
  UNREGISTERED_RECONCILER,
} from "~/server/kernel/claim";
import { machineryErrorText } from "~/server/kernel/error-presentation";
import { householdGateLock } from "~/server/kernel/gate";
import { productionKernel } from "~/server/kernel/kernel";
import type { KernelRegistry } from "~/server/kernel/registry";
import { isoText } from "~/server/kernel/sql-time";
import { ASK } from "~/server/kernel/vocab";
import { askWork, claimWork, passWork } from "~/server/kernel/work-state";
import { retryDoCall } from "~/server/lib/do-retry";
import { getHouseholdMachineryStub } from "~/server/machinery/client";
import type {
  ScheduledPassEntry,
  ScheduleStateSnapshot,
} from "~/server/machinery/household/rpc";

export function kernelWorkRows(
  features: readonly string[],
  recovery: AskRecoveryPolicies,
  scopeKinds: Iterable<string>,
  itemId?: string,
): SQL {
  // Targeted Background Work lookups keep the public item IDs of each kind.
  const target = (type: SQL, name: SQL, key: SQL) =>
    itemId
      ? sql`AND md5(${type} || ':' || ${name} || ':' || ${key})=${itemId}`
      : sql``;
  const timing = sql`"availableAt", "createdAt", "updatedAt", "claimDeadline", "claimToken", "admittedAt"`;
  const shared = sql`${timing}, "waitCause", attempts, "lastError"`;
  const registeredScope = sql`d."scopeKind" = ANY(${textArrayParam([...scopeKinds])})`;
  return sql`
    SELECT ${"scope"}::text AS type, "scopeKind" AS name, "scopeKey" AS key, NULL::uuid AS id,
      ${timing}, ${exhaustionWaitCause(
        sql`d`,
        sql`${MAX_SCOPE_ATTEMPTS}`,
        registeredScope,
      )} AS "waitCause",
      attempts, "lastError", ${MAX_SCOPE_ATTEMPTS}::int AS "maxAttempts",
      NULL::text AS state, false AS hosted, NULL::text AS executor, NULL::text AS "claimPartition",
      NULL::uuid AS "runId", NULL::jsonb AS cursor, NULL::timestamp AS "doneAt",
      NULL::timestamp AS "cancelledAt", 0 AS "transientFailures",
      "admittedAt" IS NULL AS routine, ${registeredScope} AS runnable, false AS settled, NULL::text AS "includedRoute"
    FROM "ScopeDirty" d WHERE true ${target(
      sql`CASE WHEN attempts >= ${MAX_SCOPE_ATTEMPTS} AND NOT (${registeredScope})
        THEN ${"finding"}::text ELSE ${"scope"}::text END`,
      sql`"scopeKind"`,
      sql`"scopeKey"`,
    )}
    UNION ALL
    SELECT ${"ask"}, a.feature, a."inputHash", a.id, ${shared}, a."maxAttempts",
      a.state, a.hosted, a.executor, a."claimPartition", NULL, NULL, NULL, a."cancelledAt", 0,
      ${askRoutineSql(sql`a`)}, ${runnerAsk(sql`a`, features, recovery)},
      (${askRejectedSql(sql`a`)} OR ${settledWithoutAnswerSql(sql`a`)}), a."includedRoute"
    FROM "Ask" a WHERE ${askWork.open.sql(sql`a`)}
      ${target(sql`${"ask"}::text`, sql`a.feature`, sql`a.id::text`)}`;
}

const stuckReason = sql`CASE WHEN unknown THEN ${"unknown_outcome"}::text
  WHEN max=0 THEN ${"unregistered_reconciler"}::text
  WHEN "waitCause" = ${"attempt_limit_retrying"} THEN ${"attempt_limit_retrying"}::text
  WHEN attempts>=max AND NOT (type = ${"scope"} AND runnable) AND "waitCause" IS DISTINCT FROM 'pass_retry' THEN ${"attempt_limit"}::text END`;
const stuck = sql`(${stuckReason}) IS NOT NULL`;
const stuckGroups = sql`
  SELECT type, kind, ${stuckReason} AS reason, count(*)::int AS count
  FROM work WHERE ${stuck} GROUP BY type, kind, reason`;
const lastFinished = sql`greatest(
  (SELECT "reconciledAt" FROM "ScopeState" WHERE "reconciledAt" IS NOT NULL ORDER BY "reconciledAt" DESC NULLS LAST LIMIT 1),
  (SELECT "answeredAt" FROM "Ask" WHERE "answeredAt" IS NOT NULL ORDER BY "answeredAt" DESC NULLS LAST LIMIT 1)
)`;

const WRITE_FAILURE_CLASS_RE =
  /^\{"writeFailure":\[\{"failureClass":"([A-Za-z0-9]+)"/;

function extractWriteFailureClass(lastError: string | null): string | null {
  if (!lastError) return null;
  return WRITE_FAILURE_CLASS_RE.exec(lastError)?.[1] ?? null;
}

function maxIsoTimestamp(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

async function readMachineryDiagnostics(): Promise<{
  passes: ScheduledPassEntry[];
  schedule: ScheduleStateSnapshot | null;
}> {
  const stub = getHouseholdMachineryStub();
  if (!stub) return { passes: [], schedule: null };
  try {
    const [passes, schedule] = await Promise.all([
      retryDoCall<ScheduledPassEntry[]>(() => stub.listScheduledPasses(), {
        maxAttempts: 2,
      }),
      retryDoCall<ScheduleStateSnapshot>(() => stub.scheduleState(), {
        maxAttempts: 2,
      }),
    ]);
    return { passes, schedule };
  } catch {
    return { passes: [], schedule: null };
  }
}

type StuckPassReason = "attempt_limit" | "attempt_limit_retrying";

function stuckReasonForPass(
  pass: ScheduledPassEntry,
  registry: KernelRegistry,
): StuckPassReason | null {
  if (pass.state === "idle") return null;
  if (pass.state === "failed") return "attempt_limit";
  if (passWork.exhausted(pass)) {
    return registry.passes.get(pass.name)?.retryExhausted
      ? "attempt_limit_retrying"
      : "attempt_limit";
  }
  return null;
}

/**
 * Hard data-integrity invariants whose standing findings count as Stuck. The
 * hourly Work diagnostics publication already counts these three.
 */
const PUBLISHED_INTEGRITY = [
  "cancellationConservationViolations",
  "duplicateSettledMoney",
  "recordKeyLivenessViolations",
] as const satisfies readonly ProblemKey[];
/** Referential liveness is not published, so it is counted live within this budget. */
const LIVE_INTEGRITY_BUDGET_MS = 1_000;

const integrityKind = (key: ProblemKey) => {
  const source = problemQuery(key)?.source;
  return source?.kind === "derived" ? source.diagnostic : key;
};

/**
 * Null when the count overran its budget; Stuck then omits it rather than
 * wait. The prior timeout is restored so a caller's enclosing transaction
 * never inherits the budget.
 */
async function countLiveReferences(db: Database): Promise<number | null> {
  const timeout = (value: string) =>
    sql`SELECT set_config('statement_timeout', ${value}, true)`;
  try {
    return await withTransactionDatabase(
      db,
      async (tx) => {
        const q = repositoryQueries(tx);
        const [prior] = (
          await q.execute<{ timeout: string }>(
            sql`SELECT current_setting('statement_timeout') AS timeout`,
          )
        ).rows;
        await q.execute(timeout(String(LIVE_INTEGRITY_BUDGET_MS)));
        const count = await countReferentialLivenessViolations(tx);
        await q.execute(timeout(prior?.timeout ?? "0"));
        return count;
      },
      { accessMode: "read only" },
    );
  } catch (error) {
    if (isStatementTimeout(error)) return null;
    throw error;
  }
}

/** One Stuck group per integrity invariant with standing findings. */
async function readIntegrityGroups(
  db: Database,
): Promise<WorkStatus["stuckGroups"]> {
  const [published, references] = await Promise.all([
    loadWorkDiagnosticFacts(db),
    countLiveReferences(db),
  ]);
  const counts: (readonly [ProblemKey, number | null | undefined])[] = [
    ...PUBLISHED_INTEGRITY.map(
      (key) => [key, published?.counts?.[key]] as const,
    ),
    ["referentialLivenessViolations", references],
  ];
  return counts.flatMap(([key, count]) =>
    count
      ? [
          {
            type: "integrity" as const,
            kind: integrityKind(key),
            reason: "integrity_violation" as const,
            count,
          },
        ]
      : [],
  );
}

function mergeStuckGroups(
  sqlGroups: WorkStatus["stuckGroups"],
  passes: readonly ScheduledPassEntry[],
  registry: KernelRegistry,
): WorkStatus["stuckGroups"] {
  const counts = new Map<string, WorkStatus["stuckGroups"][number]>();
  for (const group of sqlGroups) {
    counts.set(`${group.type}\u0000${group.kind}\u0000${group.reason}`, {
      ...group,
    });
  }
  for (const pass of passes) {
    const reason = stuckReasonForPass(pass, registry);
    if (!reason) continue;
    const key = `pass\u0000${pass.name}\u0000${reason}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, {
        type: "pass",
        kind: pass.name,
        reason,
        count: 1,
      });
    }
  }
  return [...counts.values()].sort(
    (a, b) =>
      a.type.localeCompare(b.type) ||
      a.kind.localeCompare(b.kind) ||
      a.reason.localeCompare(b.reason),
  );
}

function earliestWaitingPassAt(
  passes: readonly ScheduledPassEntry[],
  registry: KernelRegistry,
  minute: Date,
): string | null {
  const minuteMs = minute.getTime();
  const inQuietHours = quietHoursEnd(minute) !== null;
  let earliestMs: number | null = null;
  for (const pass of passes) {
    if (pass.state === "idle" || pass.state === "failed") continue;
    const registered =
      registry.passes.has(pass.name) || pass.name === "calendar.invalidate";
    if (!registered) continue;
    const retryExhausted = registry.passes.get(pass.name)?.retryExhausted;
    if (passWork.exhausted(pass) && !retryExhausted) continue;
    if (passWork.leased(pass, minuteMs)) continue;
    const isRoutine = passWork.routine(pass);
    if (isRoutine && inQuietHours) continue;
    if (!pass.nextDueAt) continue;
    const dueMs = Date.parse(pass.nextDueAt);
    if (!Number.isFinite(dueMs) || dueMs > minuteMs) continue;
    const waitingSinceMs = Math.min(dueMs, Date.parse(pass.updatedAt) || dueMs);
    if (earliestMs === null || waitingSinceMs < earliestMs) {
      earliestMs = waitingSinceMs;
    }
  }
  return earliestMs !== null ? new Date(earliestMs).toISOString() : null;
}

async function workQueueSql(registry: KernelRegistry) {
  const rows = kernelWorkRows(
    runnerAskKinds(registry).map((kind) => kind.feature),
    askRecoveryPolicies(registry.asks.values()),
    registry.reconcilers.keys(),
  );
  // A scope reported unregistered keeps its attempts but counts as Stuck until claimed.
  return sql`SELECT w.*, name AS kind, coalesce(state = ${ASK.unknown}, false) AS unknown,
    CASE WHEN type = ${"scope"} AND "lastError" = ${UNREGISTERED_RECONCILER} || name
      THEN 0 ELSE "maxAttempts" END AS max
    FROM (${rows}) w WHERE type <> ${"ask"} OR (NOT settled
      AND (state = ${ASK.unknown} OR attempts >= "maxAttempts" OR hosted OR executor IS NOT NULL
        OR ${askWork.waitedOn.sql(sql`w`)}))`;
}

/**
 * Published integrity counts joined directly into `readKernelHealth`'s single
 * query so health checks keep their 1-query budget.
 */
function publishedIntegrityStuckGroupsSql(): SQL {
  const branches = PUBLISHED_INTEGRITY.map(
    (key) =>
      sql`SELECT ${"integrity"}::text AS type, ${integrityKind(key)}::text AS kind, ${"integrity_violation"}::text AS reason, ((pub.counts->>${key})::int) AS count FROM pub WHERE coalesce((pub.counts->>${key})::int, 0) > 0`,
  );
  return sql`WITH pub AS (
    SELECT CASE
      WHEN v."computedAt" IS NOT NULL AND v."decidedBy"->'outcome'->>'kind' = 'value'
        THEN v.value->'counts'
      ELSE NULL::jsonb
    END AS counts
    FROM "Project" p
    LEFT JOIN LATERAL (${declaredStoredSourceSql("project", "workDiagnosticFacts", sql`p.id`)}) v ON true
    WHERE p.shortcode = ${HOUSEHOLD_PROJECT_SHORTCODE} AND ${notDeleted("p")}
    LIMIT 1
  )
  ${sql.join(branches, sql` UNION ALL `)}`;
}

/** Household totals contain aggregate metadata only, including for private or unlinked work. */
export async function readKernelHealth(db: Database, now: Date) {
  const { registry } = await productionKernel();
  const work = await workQueueSql(registry);
  const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const at = sql`${minute.toISOString()}::timestamp`;
  const publishedIntegrity = publishedIntegrityStuckGroupsSql();
  const [healthResult, machinery] = await Promise.all([
    repositoryQueries(db).execute<
      Pick<WorkStatus, "lastFinishedAt" | "stuckGroups"> & {
        oldestWaitingAt: string | null;
      }
    >(sql`
      WITH work AS MATERIALIZED (${work}),
      stuck_groups AS (
        ${stuckGroups}
        UNION ALL
        SELECT type, kind, reason, count FROM (${publishedIntegrity}) pi
      )
      SELECT
      ${isoText(lastFinished)} AS "lastFinishedAt",
      coalesce((SELECT jsonb_agg(to_jsonb(g) ORDER BY type, kind, reason) FROM stuck_groups g), '[]'::jsonb) AS "stuckGroups",
      ${isoText(sql`min("createdAt") FILTER (WHERE
        (attempts<max OR (type = ${"scope"} AND runnable) OR "waitCause" IN ('pass_retry', ${"attempt_limit_retrying"}))
        AND NOT unknown AND ("claimDeadline" IS NULL OR "claimDeadline" <= ${at})
        AND runnable AND (NOT routine OR ${!quietHoursEnd(minute)}) AND "availableAt" <= ${at})`)} AS "oldestWaitingAt"
      FROM work`),
    readMachineryDiagnostics(),
  ]);
  const health = healthResult.rows[0];
  if (!health) throw new Error("Missing kernel health aggregate");

  const mergedStuckGroups = mergeStuckGroups(
    health.stuckGroups,
    machinery.passes,
    registry,
  );
  const lastFinishedAt = maxIsoTimestamp(
    health.lastFinishedAt,
    machinery.schedule?.lastPassFinishedAt ?? null,
  );
  const oldestPassWaiting = earliestWaitingPassAt(
    machinery.passes,
    registry,
    minute,
  );
  const oldestCandidates = [health.oldestWaitingAt, oldestPassWaiting].filter(
    (ts): ts is string => ts !== null,
  );
  const oldestWaitingMs =
    oldestCandidates.length > 0
      ? Math.min(...oldestCandidates.map((ts) => Date.parse(ts)))
      : null;

  return {
    readAt: now.toISOString(),
    lastFinishedAt,
    stuckGroups: mergedStuckGroups,
    behind:
      oldestWaitingMs !== null && oldestWaitingMs < now.getTime() - 5 * 60_000,
    stuckCount: mergedStuckGroups.reduce(
      (total, group) => total + group.count,
      0,
    ),
  };
}

// The classification comes before potentially capped raw driver details.
const retainedWriteFailureClass = sql`substring("lastError" FROM '^[{]"writeFailure":[{]"failureClass":"([A-Za-z0-9]+)"')`;

/** Stuck work diagnostics, including failures with no record gap. */
export async function readKernelDiagnostics(
  db: Database,
  viewer: ActorContext,
) {
  const q = repositoryQueries(db);
  const kernel = await productionKernel();
  const work = await workQueueSql(kernel.registry);
  const [
    groups,
    failures,
    finished,
    writeFailures,
    gate,
    machinery,
    integrity,
  ] = await Promise.all([
    q.execute<z.infer<typeof workDiagnostics>["groups"][number]>(
      sql`WITH work AS (${work}) ${stuckGroups} ORDER BY type, kind, reason`,
    ),
    q.execute<
      z.infer<typeof workDiagnostics>["failures"][number]
    >(sql`WITH work AS (${work}) SELECT
        CASE WHEN type=${"ask"} THEN jsonb_build_object('type',type,'id',id)
          ELSE jsonb_build_object('type',type,${"kind"}::text,kind,'key',key) END AS target,
        kind, ${stuckReason} AS reason, unknown, coalesce(${retainedWriteFailureClass}, (SELECT "errorClass" FROM "ScopeState" s
          WHERE work.type=${"scope"} AND s."scopeKind"=work.kind AND s."scopeKey"=work.key)) AS "failureClass",
        coalesce("lastError", CASE WHEN unknown THEN 'Execution outcome is unknown' ELSE 'Attempt limit reached' END) AS error, ${isoText(sql`"updatedAt"`)} AS at
        FROM work WHERE ${stuck} ORDER BY "updatedAt" LIMIT 100`),
    q.execute<{ at: string | null }>(
      sql`SELECT ${isoText(lastFinished)} AS at`,
    ),
    q.execute<
      z.infer<typeof workDiagnostics>["retainedWriteFailures"][number]
    >(sql`WITH failures AS (
        SELECT ${retainedWriteFailureClass} AS class
        FROM (${work}) work
        WHERE "lastError" LIKE '{"writeFailure":%'
      ) SELECT class AS "failureClass", count(*)::int AS count FROM failures
        WHERE class IS NOT NULL GROUP BY class ORDER BY class`),
    q.execute<
      Omit<z.infer<typeof workDiagnostics>["writeGate"], "retainedRefusalCount">
    >(sql`
        SELECT ${isoText(sql`statement_timestamp() AT TIME ZONE 'UTC'`)} AS "observedAt",
          count(*) FILTER (WHERE NOT l.granted)::int AS waiting,
          round(extract(epoch FROM max(clock_timestamp() - l.waitstart)
            FILTER (WHERE NOT l.granted)) * 1000)::int AS "longestCurrentWaitMs",
          round(extract(epoch FROM max(clock_timestamp() - a.xact_start)
            FILTER (WHERE l.granted)) * 1000)::int AS "holderTransactionAgeMs",
          NULL AS "refusalCount"
        FROM pg_locks l LEFT JOIN pg_stat_activity a USING (pid)
        WHERE ${householdGateLock}
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`),
    readMachineryDiagnostics(),
    readIntegrityGroups(db),
  ]);

  const safeFailures = await Promise.all(
    failures.rows.map(async (row) => {
      let error = row.error;
      let publicRecord: { entity: string; id: string } | null = null;
      let label =
        row.target.type === "scope"
          ? `Record reconciliation · ${row.target.kind}`
          : "Background work";
      if (row.target.type === "ask") {
        const linked = await q.execute<{
          entity: string;
          id: string;
          inputHash: string;
          feature: string;
          shortcode: string | null;
        }>(sql`
        SELECT k.entity, k."entityId" AS id, e.shortcode, a."inputHash", a.feature FROM "Ask" a
        LEFT JOIN "AskScope" s ON s."askId"=a.id
        LEFT JOIN "RecordKey" k ON k."scopeKind"=s."scopeKind" AND k."scopeKey"=s."scopeKey"
          AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
        LEFT JOIN "Entity" e ON e.id=k."entityId" AND e.kind=k.entity
        WHERE a.id=${row.target.id}::uuid`);
        label =
          kernel.registry.asks.get(linked.rows[0]?.feature ?? "")?.label ??
          "Answer needed";
        error = "Open the record's machinery to inspect this answer.";
        for (const record of linked.rows) {
          if (
            !record.entity ||
            !record.id ||
            !kernel.registry.machinery.has(record.entity)
          )
            continue;
          const read = await kernel.machinery(db, viewer, record);
          const ask = read.asks.find(
            (ask) => ask.inputHash === record.inputHash,
          );
          if (!ask?.lastError) {
            error = "Answer diagnostics are unavailable to this viewer.";
            break;
          }
          error = ask.lastError;
          if (record.shortcode)
            publicRecord = { entity: record.entity, id: record.shortcode };
        }
      }
      const recordRows =
        row.target.type === "scope"
          ? await q.execute<{ entity: string; id: string }>(sql`
        SELECT e.kind AS entity, e.shortcode AS id FROM "RecordKey" k JOIN "Entity" e ON e.id=k."entityId" AND e.kind=k.entity
        WHERE k."scopeKind"=${row.target.kind} AND k."scopeKey"=${row.target.key} AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
        AND ${notDeleted("e")} AND e."mergedIntoId" IS NULL ORDER BY e.shortcode LIMIT 1`)
          : null;
      return {
        ...row,
        record: recordRows?.rows[0] ?? publicRecord,
        label,
        error: machineryErrorText(error) ?? "",
      };
    }),
  );

  const passFailures: z.infer<typeof workDiagnostics>["failures"] = [];
  const writeFailureCounts = new Map<string, number>();
  for (const row of writeFailures.rows) {
    writeFailureCounts.set(row.failureClass, row.count);
  }
  for (const pass of machinery.passes) {
    if (pass.state !== "idle") {
      const failureClass = extractWriteFailureClass(pass.lastError);
      if (failureClass) {
        writeFailureCounts.set(
          failureClass,
          (writeFailureCounts.get(failureClass) ?? 0) + 1,
        );
      }
    }
    const reason = stuckReasonForPass(pass, kernel.registry);
    if (!reason) continue;
    passFailures.push({
      target: { type: "pass", kind: pass.name, key: pass.key },
      kind: pass.name,
      reason,
      record: null,
      label: "Background work",
      unknown: false,
      failureClass: extractWriteFailureClass(pass.lastError),
      error: machineryErrorText(pass.lastError) ?? "Attempt limit reached",
      at: pass.updatedAt,
    });
  }

  const mergedWriteFailures = [...writeFailureCounts.entries()]
    .map(([failureClass, count]) => ({ failureClass, count }))
    .sort((a, b) => a.failureClass.localeCompare(b.failureClass));
  const retainedRefusalCount = mergedWriteFailures.reduce(
    (count, row) =>
      row.failureClass === "HouseholdWriteBusyError" ||
      row.failureClass === "QueuedHouseholdGateBusyError"
        ? count + row.count
        : count,
    0,
  );
  const mergedGroups = mergeStuckGroups(
    [...groups.rows, ...integrity],
    machinery.passes,
    kernel.registry,
  );
  const mergedFailures = [...safeFailures, ...passFailures]
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .slice(0, 100);
  const lastFinishedAt = maxIsoTimestamp(
    finished.rows[0]?.at ?? null,
    machinery.schedule?.lastPassFinishedAt ?? null,
  );

  return workDiagnostics.parse({
    groups: mergedGroups,
    writeGate: { ...gate.rows[0], retainedRefusalCount },
    lastFinishedAt,
    failures: mergedFailures,
    retainedWriteFailures: mergedWriteFailures,
  });
}

const free = claimWork.unleased.sql(sql`"Ask"`);

/** One atomic refusal fence: completed or actively claimed work cannot be reset. */
export async function retryKernelWork(
  db: Database,
  target: z.infer<typeof workRetryTarget>,
  actor: ActorContext,
): Promise<{ retried: boolean }> {
  const q = repositoryQueries(db);
  if (target.type === "ask") {
    const result = await q.execute<{ inputHash: string; state: string }>(
      sql`SELECT "inputHash", state FROM "Ask" WHERE id=${target.id}::uuid AND "cancelledAt" IS NULL AND state<>${ASK.answered} AND (attempts >= "maxAttempts" OR state=${ASK.unknown}) AND ${free}`,
    );
    const ask = result.rows[0];
    if (!ask) return { retried: false };
    await decide(db, actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `ask:${ask.inputHash}`,
        field: "outcome",
        value: "retry",
      },
    ]);
    return { retried: true };
  }

  const stub = getHouseholdMachineryStub();
  if (!stub) return { retried: false };
  const current = await retryDoCall<ScheduledPassEntry | null>(
    () => stub.getScheduledPass(target.kind, target.key),
    { maxAttempts: 2 },
  );
  if (!current || current.state === "idle") return { retried: false };
  if (passWork.leased(current, Date.now())) return { retried: false };
  if (current.state !== "failed" && current.attempts < current.maxAttempts) {
    return { retried: false };
  }
  return retryDoCall<{ retried: boolean }>(
    () => stub.retryPass(target.kind, target.key),
    {
      maxAttempts: 2,
    },
  );
}
