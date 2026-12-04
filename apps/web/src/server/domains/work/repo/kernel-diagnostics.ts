import type { ActorContext } from "@cubby/schemas/context";
import {
  workDiagnostics,
  type WorkStatus,
  type workRetryTarget,
} from "@cubby/schemas/work-status";
import { sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { openAskWorkWhere } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  askRecoveryPolicies,
  type AskRecoveryPolicies,
  askRejectedSql,
  settledWithoutAnswerSql,
} from "~/server/kernel/ask-rejection";
import {
  askHasLiveWaiter,
  askRoutineSql,
  runnerAsk,
  runnerAskKinds,
  MAX_SCOPE_ATTEMPTS,
  exhaustionWaitCause,
  passRetriesExhaustion,
  promotedPassCursorSql,
  UNREGISTERED_RECONCILER,
} from "~/server/kernel/claim";
import type { Pass } from "~/server/kernel/define";
import { machineryErrorText } from "~/server/kernel/error-presentation";
import { householdGateLock } from "~/server/kernel/gate";
import { productionKernel } from "~/server/kernel/kernel";
import { passRoutineSql } from "~/server/kernel/pass-timing";
import { isoText } from "~/server/kernel/sql-time";
import { ASK } from "~/server/kernel/vocab";
import { wakeAfterCommit } from "~/server/kernel/wake";

export function kernelWorkRows(
  features: readonly string[],
  recovery: AskRecoveryPolicies,
  passes: Iterable<Pass>,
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
  const retriesExhausted = passRetriesExhaustion(sql`p`, passes);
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
    FROM "Ask" a WHERE ${openAskWorkWhere(sql`a.state`, sql`a."cancelledAt"`)}
      ${target(sql`${"ask"}::text`, sql`a.feature`, sql`a.id::text`)}
    UNION ALL
    SELECT ${"pass"}, p.name, p.key, NULL, ${timing},
      ${exhaustionWaitCause(sql`p`, sql`p."maxAttempts"`, retriesExhausted)}, p.attempts, p."lastError", p."maxAttempts",
      NULL, false, NULL, p."claimPartition", p."runId", p.cursor, p."doneAt", p."cancelledAt",
      p."transientFailures", ${passRoutineSql(sql`p`)}, true, false, NULL
    FROM "Pass" p WHERE p."doneAt" IS NULL AND p."cancelledAt" IS NULL
      ${target(sql`${"pass"}::text`, sql`p.name`, sql`p.key`)}`;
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
  (SELECT "answeredAt" FROM "Ask" WHERE "answeredAt" IS NOT NULL ORDER BY "answeredAt" DESC NULLS LAST LIMIT 1),
  (SELECT "doneAt" FROM "Pass" WHERE "doneAt" IS NOT NULL AND name <> 'mail.check' ORDER BY "doneAt" DESC NULLS LAST LIMIT 1)
)`;

async function workQueueSql() {
  const { registry } = await productionKernel();
  const rows = kernelWorkRows(
    runnerAskKinds(registry).map((kind) => kind.feature),
    askRecoveryPolicies(registry.asks.values()),
    registry.passes.values(),
    registry.reconcilers.keys(),
  );
  // A scope reported unregistered keeps its attempts but counts as Stuck until claimed.
  return sql`SELECT w.*, name AS kind, coalesce(state = ${ASK.unknown}, false) AS unknown,
    CASE WHEN type = ${"scope"} AND "lastError" = ${UNREGISTERED_RECONCILER} || name
      THEN 0 ELSE "maxAttempts" END AS max
    FROM (${rows}) w WHERE type <> ${"ask"} OR (NOT settled
      AND (state = ${ASK.unknown} OR attempts >= "maxAttempts" OR hosted OR executor IS NOT NULL
        OR ${askHasLiveWaiter(sql`w`)}))`;
}

/** Household totals contain aggregate metadata only, including for private or unlinked work. */
export async function readKernelHealth(db: Database, now: Date) {
  const work = await workQueueSql();
  const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const at = sql`${minute.toISOString()}::timestamp`;
  const {
    rows: [health],
  } = await repositoryQueries(db).execute<
    Pick<WorkStatus, "lastFinishedAt" | "stuckGroups"> & {
      oldestWaitingAt: string | null;
    }
  >(sql`
    WITH work AS MATERIALIZED (${work}), stuck_groups AS (${stuckGroups}) SELECT
    ${isoText(lastFinished)} AS "lastFinishedAt",
    coalesce((SELECT jsonb_agg(to_jsonb(g) ORDER BY type, kind, reason) FROM stuck_groups g), '[]'::jsonb) AS "stuckGroups",
    ${isoText(sql`min("createdAt") FILTER (WHERE
      (attempts<max OR (type = ${"scope"} AND runnable) OR "waitCause" IN ('pass_retry', ${"attempt_limit_retrying"}))
      AND NOT unknown AND ("claimDeadline" IS NULL OR "claimDeadline" <= ${at})
      AND runnable AND (NOT routine OR ${!quietHoursEnd(minute)}) AND "availableAt" <= ${at})`)} AS "oldestWaitingAt"
    FROM work`);
  if (!health) throw new Error("Missing kernel health aggregate");
  return {
    readAt: now.toISOString(),
    lastFinishedAt: health.lastFinishedAt,
    stuckGroups: health.stuckGroups,
    behind:
      health.oldestWaitingAt !== null &&
      Date.parse(health.oldestWaitingAt) < now.getTime() - 5 * 60_000,
    stuckCount: health.stuckGroups.reduce(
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
  const work = await workQueueSql();
  const [groups, failures, finished, writeFailures, gate] = await Promise.all([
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
  ]);
  const kernel = await productionKernel();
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
  const retainedRefusalCount = writeFailures.rows.reduce(
    (count, row) =>
      row.failureClass === "HouseholdWriteBusyError" ||
      row.failureClass === "QueuedHouseholdGateBusyError"
        ? count + row.count
        : count,
    0,
  );
  return workDiagnostics.parse({
    groups: groups.rows,
    writeGate: { ...gate.rows[0], retainedRefusalCount },
    lastFinishedAt: finished.rows[0]?.at ?? null,
    failures: safeFailures,
    retainedWriteFailures: writeFailures.rows,
  });
}

/**
 * Not actively claimed: no token, or a token whose deadline passed or was
 * cleared. An expired external Ask keeps its executor's token with no
 * deadline, and is retryable like any other lapsed claim.
 */
const free = sql`("claimToken" IS NULL OR NOT coalesce("claimDeadline" > now(), false))`;

/** One atomic refusal fence: completed or actively claimed work cannot be reset. */
export async function retryKernelWork(
  db: Database,
  target: z.infer<typeof workRetryTarget>,
  actor: ActorContext,
) {
  const q = repositoryQueries(db);
  if (target.type === "ask") {
    const result = await q.execute<{ inputHash: string; state: string }>(
      sql`SELECT "inputHash", state FROM "Ask" WHERE id=${target.id}::uuid AND "cancelledAt" IS NULL AND state<>${ASK.answered} AND (attempts >= "maxAttempts" OR state=${ASK.unknown}) AND ${free}`,
    );
    const ask = result.rows[0];
    if (!ask) return { retried: false };
    const { decide } = await import("~/server/kernel/api");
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
  const common = sql`attempts=0, "availableAt"=now(), "lastError"=NULL, "waitCause"=NULL,
    "claimToken"=NULL, "claimDeadline"=NULL, "updatedAt"=now()`;
  // A member's retry runs now even when the Pass is routine work.
  const result = await q.execute<{ retried: number }>(
    sql`UPDATE "Pass" SET ${common}, "transientFailures" = 0,
      cursor = ${promotedPassCursorSql(sql`cursor`)} WHERE name=${target.kind} AND key=${target.key} AND attempts>="maxAttempts" AND "doneAt" IS NULL AND "cancelledAt" IS NULL AND ${free} RETURNING 1`,
  );
  if (!result.rows.length) return { retried: false };
  await wakeAfterCommit(db);
  return { retried: true };
}
