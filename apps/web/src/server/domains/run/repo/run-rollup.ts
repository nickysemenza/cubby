import {
  summarizeRunWait,
  type WorkWaitingOnReason,
  type RunWaitingOn,
} from "@cubby/schemas/execution";
import type { RunId } from "@cubby/schemas/identifiers";
import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { QUIET_HOURS_END } from "@cubby/shared/client-constants";
import { inArray, sql, type SQL } from "drizzle-orm";

import { formatInstant } from "~/lib/date-format";
import {
  householdDateTime,
  householdLocalDate,
  quietHoursEnd,
} from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { outer, related } from "~/server/db/helpers/related";
import { openAskWorkWhere } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/retained-tables";
import {
  preparedImportWaitingSql,
  PREPARED_IMPORT_WAIT,
  fundingWaitUntilSql,
} from "~/server/domains/run/repo/run-execution";
import {
  memberStoppedRunPredicate,
  retiredRunPredicate,
  queuedMailDiscoveryPredicate,
  parkedMailDiscoveryPredicate,
  historicalRoutineRunPredicate,
  settledAiRunPredicate,
} from "~/server/domains/run/repo/work-attention";
import { askStuckSql } from "~/server/kernel/ask-rejection";

const STALE_RUN_GRACE_MS = 15 * 60_000;

/**
 * Pure helper evaluating whether a reported run summary showed live progress
 * or an explicit wait within the stale grace window.
 */
export function hostedRunLive(live: ActiveRunSummary, now: Date): boolean {
  if (live.finishedAt !== null) return false;
  const cutoffMs = now.getTime() - STALE_RUN_GRACE_MS;
  const explicitWait =
    live.yieldedToDaylight ||
    (live.waitingCause !== null &&
      (live.retryAt === null || Date.parse(live.retryAt) > cutoffMs));
  return (
    explicitWait ||
    (live.status === "running" && Date.parse(live.updatedAt) > cutoffMs)
  );
}

/** Whether the outer Run has an active scope on a stuck Ask. */
function runHasStuckAskSql({
  population = false,
}: { population?: boolean } = {}): SQL<boolean> {
  const id = outer(run.id);
  const activeScope = sql`s."runId" IS NOT NULL AND s."cancelledAt" IS NULL`;
  // The planner overestimates exhausted Asks. Keep the scope lookup keyed by
  // each actual stuck id so a population read cannot scan the waiter table.
  return population
    ? sql<boolean>`${id} IN (
      WITH stuck_asks AS MATERIALIZED (SELECT a.id FROM "Ask" a WHERE ${askStuckSql(sql`a`)})
      SELECT scope."runId" FROM stuck_asks a CROSS JOIN LATERAL (
        SELECT s."runId" FROM "AskScope" s WHERE s."askId" = a.id AND ${activeScope} OFFSET 0
      ) scope
    )`
    : sql<boolean>`EXISTS (SELECT 1 FROM "Ask" a JOIN "AskScope" s ON s."askId" = a.id
      WHERE ${activeScope} AND ${askStuckSql(sql`a`)} AND s."runId" = ${id})`;
}

export function runStalledSql({
  now = new Date(Math.floor(Date.now() / 60_000) * 60_000),
  population = false,
  hasStuckAsk = runHasStuckAskSql({ population }),
  hasActiveNonStuckAsk: precomputedActiveNonStuckAsk,
}: {
  now?: Date;
  population?: boolean;
  hasStuckAsk?: SQL<boolean>;
  hasActiveNonStuckAsk?: SQL<boolean>;
} = {}): SQL<boolean> {
  const id = outer(run.id);

  const cutoff = new Date(now.getTime() - STALE_RUN_GRACE_MS);
  const morning = householdDateTime(
    householdLocalDate(now),
    QUIET_HOURS_END * 60,
  );
  const automaticHadTime = !quietHoursEnd(now) && cutoff >= morning;
  const hasActiveNonStuckAsk =
    precomputedActiveNonStuckAsk ??
    sql`EXISTS (
    SELECT 1 FROM "AskScope" s JOIN "Ask" a ON a.id = s."askId"
    WHERE s."runId" = ${id} AND s."cancelledAt" IS NULL
      AND ${openAskWorkWhere(sql`a.state`, sql`a."cancelledAt"`)}
      AND NOT ${askStuckSql(sql`a`)}
  )`;
  const staleRunning = sql`(${outer(run.status)} = ${runStatus.enum.running}
    AND (${automaticHadTime} OR NOT ${outer(run.routine)})
    AND coalesce(${outer(run.heartbeatAt)}, ${outer(run.updatedAt)}) <= ${cutoff.toISOString()}::timestamp
    AND NOT ${hasActiveNonStuckAsk})`;

  return sql<boolean>`(${run.purpose} <> ${runPurpose.enum.agent_work} AND NOT ${parkedMailDiscoveryPredicate({ purpose: outer(run.purpose), status: outer(run.status), failureCode: outer(run.failureCode) })} AND (${hasStuckAsk} OR ${staleRunning}))`;
}

export type RunRollup = {
  runId: string;
  waitingOn: RunWaitingOn | null;
  stalled: boolean;
};

/** Run waiting state comes directly from Postgres Run rows and requesting Ask links. */
export async function readRunRollups(
  db: Database,
  ids: readonly RunId[],
  now = new Date(),
): Promise<RunRollup[]> {
  if (!ids.length) return [];
  const q = repositoryQueries(db);
  const [owners, asks] = await Promise.all([
    q
      .select({
        id: run.id,
        code: run.shortcode,
        status: run.status,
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
    q.execute<{
      runId: string;
      state: string;
      waitCause: string | null;
      stuck: boolean;
    }>(sql`
      SELECT DISTINCT s."runId", a.id, a.state, a."waitCause", ${askStuckSql(sql`a`)} AS stuck
      FROM "AskScope" s JOIN "Ask" a ON a.id = s."askId"
      WHERE s."runId" = ANY(${textArrayParam(ids)}::uuid[]) AND s."cancelledAt" IS NULL
        AND ${openAskWorkWhere(sql`a.state`, sql`a."cancelledAt"`)}`),
  ]);
  return owners.map((owner) => {
    const counts: Partial<Record<WorkWaitingOnReason, number>> = {};
    if (owner.status === "running" && !owner.stalled) {
      counts.leased = 1;
    }
    const runAsks = asks.rows.filter((item) => item.runId === owner.id);
    for (const ask of runAsks) {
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
            groups: [],
            perMinute: new Map(),
            paceMinutes: 7 * 24 * 60,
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
