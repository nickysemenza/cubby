import {
  summarizeRunWait,
  type WorkWaitingOnReason,
  type RunWaitingOn,
} from "@cubby/schemas/execution";
import type { RunId } from "@cubby/schemas/identifiers";
import { askState } from "@cubby/schemas/kernel/machinery";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { inArray, sql, type SQL } from "drizzle-orm";

import { formatInstant } from "~/lib/date-format";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { outer, related } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/retained-tables";
import { askStuckSql } from "~/server/kernel/ask-rejection";

import {
  readRunPasses,
  preparedImportWaitingSql,
  PREPARED_IMPORT_WAIT,
  readDuePassPositions,
  runPassRollup,
  runPassStalled,
  runPassWorking,
  fundingWaitUntilSql,
} from "./run-execution";
import {
  memberStoppedRunPredicate,
  retiredRunPredicate,
  queuedMailDiscoveryPredicate,
  parkedMailDiscoveryPredicate,
  historicalRoutineRunPredicate,
  settledAiRunPredicate,
} from "./work-attention";
export function runStalledSql({
  now = new Date(Math.floor(Date.now() / 60_000) * 60_000),
  population = false,
}: { now?: Date; population?: boolean } = {}): SQL<boolean> {
  const id = outer(run.id);
  const activeScope = sql`s."runId" IS NOT NULL AND s."cancelledAt" IS NULL`;
  const stuck = sql`FROM "Ask" a JOIN "AskScope" s ON s."askId" = a.id
    WHERE ${activeScope} AND ${askStuckSql(sql`a`)}`;
  // The planner overestimates exhausted Asks. Keep the scope lookup keyed by
  // each actual stuck id so a population read cannot scan the waiter table.
  const hasStuckAsk = population
    ? sql`${id} IN (
      WITH stuck_asks AS MATERIALIZED (SELECT a.id FROM "Ask" a WHERE ${askStuckSql(sql`a`)})
      SELECT scope."runId" FROM stuck_asks a CROSS JOIN LATERAL (
        SELECT s."runId" FROM "AskScope" s WHERE s."askId" = a.id AND ${activeScope} OFFSET 0
      ) scope
    )`
    : sql`EXISTS (SELECT 1 ${stuck} AND s."runId" = ${id})`;
  return sql<boolean>`(${run.purpose} <> ${runPurpose.enum.agent_work} AND NOT ${parkedMailDiscoveryPredicate({ purpose: outer(run.purpose), status: outer(run.status), failureCode: outer(run.failureCode) })} AND NOT ${runPassWorking(id, population, sql`${now.toISOString()}::timestamp`)} AND (
    ${runPassStalled(id, now, population).matches} OR ${hasStuckAsk}))`;
}
export type RunRollup = {
  runId: string;
  waitingOn: RunWaitingOn | null;
  stalled: boolean;
};
/** Run waiting state comes from its kernel claims and requesting Ask links. */
export async function readRunRollups(
  db: Database,
  ids: readonly RunId[],
  now = new Date(),
): Promise<RunRollup[]> {
  if (!ids.length) return [];
  const q = repositoryQueries(db);
  const [owners, passes, positions, asks] = await Promise.all([
    q
      .select({
        id: run.id,
        code: run.shortcode,
        status: run.status,
        commitSeq: run.commitSeq,
        prepared: preparedImportWaitingSql({
          id: outer(run.id),
          status: outer(run.status),
          purpose: outer(run.purpose),
        }),
        failureCode: run.failureCode,
        funding: sql<
          string | null
        >`to_char((${fundingWaitUntilSql(sql`${run.id}`)}), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        stalled: runStalledSql({ now }),
      })
      .from(run)
      .where(inArray(run.id, [...ids])),
    readRunPasses(db, ids),
    readDuePassPositions(db, ids),
    q.execute<{ runId: string; state: string; waitCause: string | null }>(sql`
      SELECT DISTINCT s."runId", a.id, a.state, a."waitCause" FROM "AskScope" s JOIN "Ask" a ON a.id = s."askId"
      WHERE s."runId" = ANY(${textArrayParam(ids)}::uuid[]) AND s."cancelledAt" IS NULL
        AND a."cancelledAt" IS NULL AND a.state <> ${askState.enum.answered}`),
  ]);
  return owners.map((owner) => {
    const pass = runPassRollup(passes.get(owner.id), positions.get(owner.id));
    const counts: Partial<Record<WorkWaitingOnReason, number>> = {};
    if (pass) counts[pass.reason] = 1;
    else if (owner.commitSeq !== null && owner.status === "running") {
      counts.leased = 1;
    }
    for (const ask of asks.rows.filter((item) => item.runId === owner.id)) {
      const reason =
        ask.state === "sent"
          ? "leased"
          : ask.waitCause === "funding"
            ? "waiting_funding"
            : "due";
      counts[reason] = (counts[reason] ?? 0) + 1;
    }
    if (owner.status === "paused") counts.paused = 1;
    return {
      runId: owner.code,
      stalled: owner.stalled,
      waitingOn: owner.prepared
        ? {
            reason: "blocked",
            label: PREPARED_IMPORT_WAIT,
            kind: null,
            position: null,
            total: null,
            perMinute: null,
            paceMinutes: 7 * 24 * 60,
            etaAt: null,
            errorClass: null,
            jobs: null,
          }
        : summarizeRunWait({
            now,
            formatTime: (at) => formatInstant(at, "clock"),
            waitingForFunding:
              owner.status === "paused_auth" &&
              owner.failureCode === "execution_limit",
            fundingResumeAt: owner.funding ? new Date(owner.funding) : null,
            groups: pass?.group ? [pass.group] : [],
            perMinute: new Map(
              pass?.group && pass.perMinute
                ? [[pass.group.kind, pass.perMinute]]
                : [],
            ),
            paceMinutes: pass?.paceMinutes ?? 7 * 24 * 60,
            counts,
            expiredLeases: 0,
          }),
    };
  });
}

/** Member stops and retirement stay in history; successors take over stopped work. */
export function runNeedsAttentionSql(): SQL<boolean> {
  // `IS NOT NULL` lets the planner read the few successor rows through
  // `Run_predecessorRunId_idx`; without it a list-wide OR hashes every live Run.
  const successor = related(
    run,
    (next) =>
      sql`${next.predecessorRunId} = ${outer(run.id)} AND ${next.predecessorRunId} IS NOT NULL`,
  ).exists();
  return sql<boolean>`(NOT ${memberStoppedRunPredicate(sql`${run.failureCode}`)} AND NOT ${retiredRunPredicate(sql`${run.retiredAt}`)}
    AND NOT ${queuedMailDiscoveryPredicate({ id: outer(run.id), purpose: sql`${run.purpose}`, status: sql`${run.status}`, failureCode: sql`${run.failureCode}`, progress: sql`${run.progress}` })}
    AND (${runStalledSql()} OR (${run.status} IN (${runStatus.enum.paused},${runStatus.enum.paused_auth},${runStatus.enum.needs_review},${runStatus.enum.failed},${runStatus.enum.dispatch_failed}) AND NOT ${successor} AND NOT ${historicalRoutineRunPredicate({ id: outer(run.id), purpose: sql`${run.purpose}`, status: sql`${run.status}`, trigger: sql`${run.trigger}`, endedAt: sql`${run.endedAt}`, failureCode: sql`${run.failureCode}` })} AND NOT ${settledAiRunPredicate({ id: outer(run.id), purpose: sql`${run.purpose}`, status: sql`${run.status}`, failureCode: sql`${run.failureCode}` })})))`;
}
