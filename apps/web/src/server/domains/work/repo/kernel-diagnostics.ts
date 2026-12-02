import type { ActorContext } from "@cubby/schemas/context";
import {
  workDiagnostics,
  workStatus,
  type workRetryTarget,
} from "@cubby/schemas/work-status";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { boundTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  remainingWorkReadMs,
  withWorkReadBudget,
  workReadPageSize,
} from "~/server/db/work-read-budget";
import { workReadTransaction } from "~/server/generic/work-queue/repo/work-read-transaction";
import { askRejectedSql } from "~/server/kernel/ask-rejection";
import {
  askHasLiveWaiter,
  askRoutineSql,
  runnerAsk,
  runnerAskKinds,
  MAX_SCOPE_ATTEMPTS,
  promotedPassCursorSql,
  UNREGISTERED_RECONCILER,
} from "~/server/kernel/claim";
import { machineryErrorText } from "~/server/kernel/error-presentation";
import { productionKernel } from "~/server/kernel/kernel";
import { passRoutineSql } from "~/server/kernel/pass-timing";
import { isoText } from "~/server/kernel/sql-time";
import { ASK } from "~/server/kernel/vocab";
import { wakeAfterCommit } from "~/server/kernel/wake";
import { jsonCursor } from "~/server/lib/json-cursor";

// A scope a Worker reported unregistered keeps its attempts so the next
// Worker can claim it; until one does, it is Stuck with that report.
const unfinishedWork = (
  features: readonly string[],
) => sql`SELECT ${"scope"}::text AS type, "scopeKind" AS kind, "scopeKey" AS key,
      NULL::uuid AS id, "availableAt", "createdAt", "updatedAt", "claimToken", "claimDeadline", attempts,
      CASE WHEN "lastError" = ${UNREGISTERED_RECONCILER} || "scopeKind" THEN 0 ELSE ${MAX_SCOPE_ATTEMPTS} END::int AS max,
      "lastError", false AS unknown, "admittedAt" IS NULL AS routine, true AS runnable
    FROM "ScopeDirty"
    UNION ALL SELECT ${"ask"}, feature, "inputHash", id, "availableAt", "createdAt", "updatedAt", "claimToken", "claimDeadline", attempts, "maxAttempts", "lastError", state=${ASK.unknown}, ${askRoutineSql(sql`"Ask"`)}, ${runnerAsk(sql`"Ask"`, features)}
    FROM "Ask" WHERE state<>${ASK.answered} AND "cancelledAt" IS NULL
      -- A runner-produced Ask still to run counts only while something waits
      -- on it, as the runner claims it; unknown and exhausted Asks always count.
      AND (state = ${ASK.unknown} OR attempts >= "maxAttempts" OR hosted OR executor IS NOT NULL
        OR ${askHasLiveWaiter(sql`"Ask"`)})
      -- A content rejection settled the Ask: it is no unfinished work.
      AND NOT ${askRejectedSql(sql`"Ask"`)}
    UNION ALL SELECT ${"pass"}, name, key, NULL::uuid, "availableAt", "createdAt", "updatedAt", "claimToken", "claimDeadline", attempts, "maxAttempts", "lastError", false, ${passRoutineSql(sql`"Pass"`)}, true
    FROM "Pass" WHERE "doneAt" IS NULL AND "cancelledAt" IS NULL`;
const stuckReason = sql`CASE WHEN unknown THEN ${"unknown_outcome"}::text
  WHEN max=0 THEN ${"unregistered_reconciler"}::text
  WHEN attempts>=max THEN ${"attempt_limit"}::text END`;
const stuck = sql`(${stuckReason}) IS NOT NULL`;
const waiting = sql`attempts<max AND NOT unknown AND NOT coalesce("claimDeadline">now(),false)`;
const lastFinished = sql`SELECT max(at) FROM (
  SELECT "reconciledAt" AS at FROM "ScopeState"
  UNION ALL SELECT "answeredAt" FROM "Ask"
  UNION ALL SELECT "doneAt" FROM "Pass" WHERE name <> 'mail.check'
) finished`;

async function workQueueSql() {
  const { registry } = await productionKernel();
  return unfinishedWork(runnerAskKinds(registry).map((kind) => kind.feature));
}

/** Household totals contain aggregate metadata only, including for private or unlinked work. */
export async function readKernelHealth(db: Database, now: Date) {
  const work = await workQueueSql();
  const aggregate = sql`
    WITH work AS MATERIALIZED (${work}), stuck_groups AS (
      SELECT type, kind, ${stuckReason} AS reason, count(*)::int AS count
      FROM work WHERE ${stuck} GROUP BY type, kind, reason
    ) SELECT
    ${isoText(sql`(${lastFinished})`)} AS "lastFinishedAt",
    coalesce((SELECT jsonb_agg(to_jsonb(g) ORDER BY type, kind, reason) FROM stuck_groups g), '[]'::jsonb) AS "stuckGroups",
    coalesce(min("createdAt") FILTER (WHERE ${waiting} AND runnable AND (NOT routine OR ${!quietHoursEnd(now)})
      AND "availableAt" <= ${now.toISOString()}::timestamp)
      < ${new Date(now.getTime() - 5 * 60_000).toISOString()}::timestamp, false) AS behind
    FROM work`;
  const health = await withWorkReadBudget(async () => {
    const q = repositoryQueries(db);
    const rows = z.object({
      rows: z.array(workStatus.omit({ readAt: true, stuckCount: true })),
    });
    if (boundTransaction(db))
      return workReadTransaction(
        db,
        async (tx) =>
          rows.parse(await repositoryQueries(tx).execute(aggregate)).rows[0],
      );
    // One simple-query message applies SET LOCAL to this aggregate's implicit transaction.
    // Its SQL contains only kernel declarations, the server clock and the scheduling verdict.
    const ms = Math.min(3000, Math.max(1, remainingWorkReadMs() ?? 3000));
    const results = await q.execute(
      sql`SET LOCAL statement_timeout = ${ms}; ${aggregate}`.inlineParams(),
    );
    return z.tuple([z.unknown(), rows]).parse(results)[1].rows[0];
  });
  if (!health) throw new Error("Missing kernel health aggregate");
  return {
    readAt: now.toISOString(),
    ...health,
    stuckCount: health.stuckGroups.reduce(
      (total, group) => total + group.count,
      0,
    ),
  };
}

const diagnosticsCursor = jsonCursor(
  z.object({
    viewer: z.string(),
    group: z.tuple([z.string(), z.string()]).nullable(),
    failure: z
      .tuple([z.string(), z.string(), z.string(), z.string(), z.string()])
      .nullable(),
  }),
  { prefix: "diag1.", invalid: "Invalid work diagnostics cursor" },
);

/** All queues share the same member diagnostics, including work with no record gap. */
export async function readKernelDiagnostics(
  db: Database,
  viewer: ActorContext,
  input: { pageSize?: number; cursor?: string } = {},
) {
  const size = workReadPageSize(input.pageSize ?? 25);
  const after = input.cursor
    ? diagnosticsCursor.decode(input.cursor)
    : undefined;
  if (after && after.viewer !== viewer.userId)
    throw new Error("Work diagnostics cursor belongs to another member");
  const q = repositoryQueries(db);
  const work = await workQueueSql();
  const groups =
    after?.group === null
      ? { rows: [] }
      : await q.execute<
          z.infer<typeof workDiagnostics>["groups"][number]
        >(sql`WITH work AS (${work}) SELECT type, kind,
      count(*) FILTER (WHERE ${waiting} AND "availableAt"<=now())::int AS due,
      count(*) FILTER (WHERE "claimToken" IS NOT NULL AND "claimDeadline">now())::int AS claimed,
      count(*) FILTER (WHERE ${waiting})::int AS waiting,
      count(*) FILTER (WHERE ${stuck})::int AS stuck,
      ${isoText(sql`min("createdAt") FILTER (WHERE ${waiting})`)} AS "oldestWaiting"
      FROM work ${after?.group ? sql`WHERE (type,kind) > (${after.group[0]}::text,${after.group[1]}::text)` : sql``} GROUP BY type,kind ORDER BY type,kind LIMIT ${size + 1}`);
  const failures =
    after?.failure === null
      ? { rows: [] }
      : await q.execute<
          z.infer<typeof workDiagnostics>["failures"][number] & {
            seek: [string, string, string, string, string];
          }
        >(sql`WITH work AS (${work}) SELECT
      CASE WHEN type=${"ask"} THEN jsonb_build_object('type',type,'id',id)
        ELSE jsonb_build_object('type',type,${"kind"}::text,kind,'key',key) END AS target,
      unknown, coalesce("lastError", CASE WHEN unknown THEN 'Execution outcome is unknown' ELSE 'Attempt limit reached' END) AS error, ${isoText(sql`"updatedAt"`)} AS at
      , jsonb_build_array("updatedAt"::text,type,kind,key,coalesce(id::text,'')) AS seek
      FROM work WHERE ${stuck} ${
        after?.failure
          ? sql`AND ("updatedAt",type,kind,key,coalesce(id::text,'')) >
      (${after.failure[0]}::timestamp,${after.failure[1]}::text,${after.failure[2]}::text,${after.failure[3]}::text,${after.failure[4]}::text)`
          : sql``
      }
      ORDER BY "updatedAt",type,kind,key,coalesce(id::text,'') LIMIT ${size + 1}`);
  const finished = await q.execute<{
    at: string | null;
  }>(sql`SELECT ${isoText(sql`(${lastFinished})`)} AS at`);
  const kernel = await productionKernel();
  const safeFailures = [];
  for (const row of failures.rows.slice(0, size)) {
    let error = row.error;
    let publicRecord: { entity: string; id: string } | null = null;
    let label =
      row.target.type === "scope" ? "Record reconciliation" : "Background work";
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
        const ask = read.asks.find((ask) => ask.inputHash === record.inputHash);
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
    safeFailures.push({
      target: row.target,
      unknown: row.unknown,
      at: row.at,
      record: recordRows?.rows[0] ?? publicRecord,
      label,
      error: machineryErrorText(error) ?? "",
    });
  }
  const group = groups.rows.length > size ? groups.rows[size - 1] : null;
  const failure = failures.rows.length > size ? failures.rows[size - 1] : null;
  return workDiagnostics.parse({
    groups: groups.rows.slice(0, size),
    nextCursor:
      group || failure
        ? diagnosticsCursor.encode({
            viewer: viewer.userId,
            group: group ? [group.type, group.kind] : null,
            failure: failure?.seek ?? null,
          })
        : null,
    lastFinishedAt: finished.rows[0]?.at ?? null,
    failures: safeFailures,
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
  const result =
    target.type === "scope"
      ? await q.execute<{ retried: number }>(
          sql`UPDATE "ScopeDirty" SET ${common} WHERE "scopeKind"=${target.kind} AND "scopeKey"=${target.key} AND attempts>=${MAX_SCOPE_ATTEMPTS} AND ${free} RETURNING 1`,
        )
      : await q.execute<{ retried: number }>(
          // A member's retry runs now even when the Pass is routine work.
          sql`UPDATE "Pass" SET ${common}, "transientFailures" = 0,
            cursor = ${promotedPassCursorSql(sql`cursor`)} WHERE name=${target.kind} AND key=${target.key} AND attempts>="maxAttempts" AND "doneAt" IS NULL AND "cancelledAt" IS NULL AND ${free} RETURNING 1`,
        );
  if (!result.rows.length) return { retried: false };
  await wakeAfterCommit(db);
  return { retried: true };
}
