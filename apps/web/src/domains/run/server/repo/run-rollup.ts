import {
  summarizeRunWait,
  type WorkWaitingOnReason,
  type RunWaitingOn,
} from "@cubby/schemas/execution";
import type { RunId } from "@cubby/schemas/identifiers";
import { ImageStatus } from "@cubby/schemas/image";
import { imageProcessingJobState } from "@cubby/schemas/image-processing";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { runStepState } from "@cubby/schemas/run-step";
import {
  QUIET_HOURS_END,
  STALE_RUN_GRACE_MINUTES,
} from "@cubby/schemas/values/client-constants";
import {
  and,
  type AnyColumn,
  eq,
  gt,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

import {
  preparedImportWaitingSql,
  PREPARED_IMPORT_WAIT,
  fundingWaitUntilSql,
} from "~/domains/run/server/repo/run-execution";
import { shopRateLimitWaitSql } from "~/domains/run/server/repo/run-timing";
import {
  memberStoppedRunPredicate,
  retiredRunPredicate,
  queuedMailDiscoveryPredicate,
  parkedMailDiscoveryPredicate,
  historicalRoutineRunPredicate,
  settledAiRunPredicate,
} from "~/domains/run/server/repo/work-attention";
import {
  SHOP_RATE_LIMIT_LABEL,
  SHOP_RATE_LIMIT_WAIT,
} from "~/domains/run/shop-rate-limit-wait";
import { formatInstant } from "~/lib/date-format";
import {
  householdDateTime,
  householdLocalDate,
  quietHoursEnd,
} from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { outer, related } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  image,
  imageProcessingJob,
  photoRunImage,
  run,
} from "~/server/db/retained-tables";

const STALE_RUN_GRACE_MS = STALE_RUN_GRACE_MINUTES * 60_000;

/**
 * Cloud descriptions run as image jobs, not Run turns, so they never beat the
 * Run's heartbeat. A job is reused across Runs, so find it from the Run's
 * pending photos and their current source (as photo progress does), never from
 * `job.runId`. A pending lease or a finish within the grace is activity; queued
 * and failed jobs are not. Uses `PhotoRunImage_run_image_work_key` and
 * `ImageProcessingJob_imageId_createdAt_idx`.
 */
const recentDescriptionWork = (
  cutoff: Date,
  runIdExpr: SQL = outer(run.id),
) => {
  const since = sql`${cutoff.toISOString()}::timestamp`;
  return related(photoRunImage, (target) => eq(target.runId, runIdExpr))
    .where((target) => eq(target.state, "pending"))
    .join(
      image,
      (source, target) =>
        sql`${source.id} = ${target.imageId} AND ${source.status} = ${ImageStatus.enum.UPLOADED}`,
    )
    .join(
      imageProcessingJob,
      (job, source) =>
        sql`${job.imageId} = ${source.id} AND ${job.sourceContentHash} = ${source.sha256}`,
    )
    .where((job) =>
      and(
        eq(job.kind, "describe_image"),
        eq(job.lane, "cloud"),
        isNull(job.supersededAt),
        or(
          and(
            eq(job.state, imageProcessingJobState.enum.pending),
            gt(job.leaseUntil, since),
          ),
          and(
            eq(job.state, imageProcessingJobState.enum.ready),
            gt(job.completedAt, since),
          ),
        ),
      ),
    )
    .exists();
};

const futureWaitTimestampSql = (expr: SQL, nowIso: string): SQL => sql`(
  ${expr} IS NOT NULL
  AND pg_input_is_valid(${expr}, 'timestamp with time zone')
  AND (${expr})::timestamptz > ${nowIso}::timestamptz
)`;

/** A Run whose heartbeat went quiet while running. */
export function runStalledSql({
  now = new Date(Math.floor(Date.now() / 60_000) * 60_000),
  alias,
}: {
  now?: Date;
  /** Optional SQL table alias (e.g. `"r"`) when embedded inside an aliased `"Run" r` query. */
  alias?: string;
} = {}): SQL<boolean> {
  const col = <C extends AnyColumn>(column: C): SQL =>
    alias
      ? sql`${sql.identifier(alias)}.${sql.identifier(column.name)}`
      : outer(column);
  const nowIso = now.toISOString();
  const cutoff = new Date(now.getTime() - STALE_RUN_GRACE_MS);
  const morning = householdDateTime(
    householdLocalDate(now),
    QUIET_HOURS_END * 60,
  );
  const automaticHadTime = !quietHoursEnd(now) && cutoff >= morning;
  const shopRetryPending = sql`CASE
    WHEN ${col(run.purpose)} = ${runPurpose.enum.shop_sync}
      AND ${col(run.failureCode)} = ${"rate_limited"}
    THEN EXISTS (${shopRateLimitWaitSql(col(run.id))})
    ELSE false END`;
  const scheduledWaitPending = sql`(
    ${futureWaitTimestampSql(sql`${col(run.progress)}->>'waitingUntil'`, nowIso)}
    OR ${futureWaitTimestampSql(sql`${col(run.progress)}->'databaseRetry'->>'until'`, nowIso)}
    OR ${futureWaitTimestampSql(sql`${col(run.progress)}->>'fundingWaitUntil'`, nowIso)}
    OR ${futureWaitTimestampSql(sql`${col(run.progress)}->>'deferredUntil'`, nowIso)}
  )`;
  const staleRunning = sql`(${col(run.status)} = ${runStatus.enum.running}
    AND (${automaticHadTime} OR NOT ${col(run.routine)})
    AND coalesce(${col(run.heartbeatAt)}, ${col(run.updatedAt)}) <= ${cutoff.toISOString()}::timestamp
    AND NOT (${shopRetryPending})
    AND NOT (${scheduledWaitPending})
    AND NOT (${col(run.purpose)} = ${runPurpose.enum.photo_inventory} AND ${recentDescriptionWork(cutoff, col(run.id))}))`;

  return sql<boolean>`(${col(run.purpose)} <> ${runPurpose.enum.agent_work} AND NOT ${parkedMailDiscoveryPredicate({ purpose: col(run.purpose), status: col(run.status), failureCode: col(run.failureCode) })} AND ${staleRunning})`;
}

export type RunRollup = {
  runId: string;
  waitingOn: RunWaitingOn | null;
  stalled: boolean;
};

/** Run waiting state comes directly from Postgres Run and RunStep rows. */
export async function readRunRollups(
  db: Database,
  ids: readonly RunId[],
  now = new Date(),
): Promise<RunRollup[]> {
  if (!ids.length) return [];
  const q = repositoryQueries(db);
  const [owners, steps] = await Promise.all([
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
        shopRetryAt: sql<
          string | null
        >`(${shopRateLimitWaitSql(outer(run.id))})`,
        stalled: runStalledSql({ now }),
      })
      .from(run)
      .where(inArray(run.id, [...ids])),
    q.execute<{ runId: string; state: string }>(sql`
      SELECT s."runId", s.state FROM "RunStep" s
      WHERE s."runId" = ANY(${textArrayParam(ids)}::uuid[])
        AND s.state IN (${runStepState.enum.running}, ${runStepState.enum.waiting})`),
  ]);
  const stepCountsByRun = new Map<
    string,
    Partial<Record<WorkWaitingOnReason, number>>
  >();
  for (const step of steps.rows) {
    const counts = stepCountsByRun.get(step.runId) ?? {};
    const reason = step.state === runStepState.enum.running ? "leased" : "due";
    counts[reason] = (counts[reason] ?? 0) + 1;
    stepCountsByRun.set(step.runId, counts);
  }
  return owners.map((owner) => {
    if (owner.shopRetryAt) {
      return {
        runId: owner.code,
        stalled: false,
        waitingOn: {
          reason: "rate_limit",
          label: SHOP_RATE_LIMIT_LABEL,
          etaAt: owner.shopRetryAt,
          kind: null,
          position: null,
          total: null,
          perMinute: null,
          paceMinutes: 7 * 24 * 60,
          errorClass: SHOP_RATE_LIMIT_WAIT,
          jobs: null,
        },
      };
    }
    const counts = stepCountsByRun.get(owner.id) ?? {};
    if (owner.status === "running" && !owner.stalled) {
      counts.leased = (counts.leased ?? 0) + 1;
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
