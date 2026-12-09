import { aiUsageStatus } from "@cubby/schemas/ai";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { ENDED_RUN_STATUSES } from "@cubby/schemas/run-work-progress";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
import { aiUsage } from "~/server/db/schema";

const DAY_MS = 24 * 60 * 60 * 1000;

const EPHEMERAL_ANSWER_RETENTION_DAYS = 30;
const AI_USAGE_RAW_RETENTION_DAYS = 30;
const MAIL_DISCOVERY_INPUT_RETENTION_DAYS = 14;
const FAILED_MAIL_DISCOVERY_INPUT_RETENTION_DAYS = 30;
const FAILED_AI_REFRESH_INPUT_RETENTION_DAYS = 30;

/**
 * Bulky checkpoint and transient coordination keys stripped from ended
 * `mail_discovery` `Run.progress` while preserving summary/provenance fields
 * so `mailboxDiscoveryProgress.safeParse` continues to pass.
 */
export const MAIL_DISCOVERY_COMPACT_PROGRESS_KEYS = [
  "page",
  "admissionRecovery",
  "databaseRetry",
  "slotYield",
  "historyPause",
  "admissionRequestedAt",
  "fundingWaitUntil",
  "fundingReleasedAt",
  "memberRequestedAt",
] as const;

const RETIRED_ANSWER_FEATURES = [
  "purchase.agent-turn",
  "entity.embedding",
] as const;

/** Wall-clock budget one retention page spends looping batches. */
const RETENTION_PAGE_BUDGET_MS = 5_000;

export type RetentionBatchOutcome = {
  affected: number;
  more: boolean;
};

/** Retention drains one phase at a time, in this order. */
export type MachineryRetentionPhase =
  | "answers"
  | "aiUsage"
  | "runInputs"
  | "runProgress";

export type MachineryRetentionCursor = {
  phase: MachineryRetentionPhase;
};

type RetentionCounts = {
  answersPruned: number;
  aiUsageRolledUp: number;
  runInputsStripped: number;
  runProgressCompacted: number;
};

export type MachineryRetentionPage = RetentionCounts & {
  /** Where the next page resumes; null once every phase has drained. */
  cursor: MachineryRetentionCursor | null;
  more: boolean;
};

/**
 * Prune retired Answer features (purchase.agent-turn, entity.embedding,
 * legacy:*) and expired ephemeral semantic-query cache rows.
 */
export async function pruneRetiredAndEphemeralAnswers(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const cutoff = new Date(
    now.getTime() - EPHEMERAL_ANSWER_RETENTION_DAYS * DAY_MS,
  );
  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH doomed AS (
      SELECT a."inputHash"
      FROM "Answer" a
      WHERE a.feature = ANY(${textArrayParam(RETIRED_ANSWER_FEATURES)})
        OR a.feature LIKE ${"legacy:%"}
        OR (a.feature = ${"semantic-query"} AND a."createdAt" < ${cutoff})
      LIMIT ${batchSize}
      FOR UPDATE OF a SKIP LOCKED
    ),
    removed AS (
      DELETE FROM "Answer" a
      USING doomed d
      WHERE a."inputHash" = d."inputHash"
      RETURNING a."inputHash"
    )
    SELECT count(*)::int AS affected FROM removed
  `);
  const affected = rows[0]?.affected ?? 0;
  return { affected, more: affected >= batchSize };
}

/**
 * Atomically roll one batch of AiUsage rows older than the raw retention window
 * into AiUsageDailyRollup and delete those raw rows.
 */
export async function rollupOldAiUsage(
  db: Database,
  options: { now?: Date; retentionDays?: number; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const retentionDays = options.retentionDays ?? AI_USAGE_RAW_RETENTION_DAYS;
  const batchSize = options.batchSize ?? 5_000;
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  const day = householdDaySql(sql`p."createdAt"`);
  const failedWithoutUsage = sql`(p.status = ${aiUsageStatus.enum.failed} AND p."inputTokens" IS NULL AND p."outputTokens" IS NULL AND p."cacheReadTokens" IS NULL AND p."cacheWriteTokens" IS NULL)`;
  const rates = sql`p."costEvidence"#>'{standard,pricingSnapshot,rates}'`;
  const avoided = sql`p."costEvidence"->'avoidedUsage'`;
  const reason = sql`p."costEvidence"->>'billingReason'`;
  const splitClass = (
    column: string,
    avoidedKey: string,
    rate: "input" | "cache_write" | "cache_read" | "output",
  ) =>
    sql`coalesce(sum(coalesce(CASE WHEN ${avoided} IS NOT NULL THEN (${avoided}->>${avoidedKey})::numeric ELSE p.${sql.identifier(column)} END, 0) * coalesce((${rates}->>${rate})::numeric, 0) / 1000000) FILTER (WHERE ${rates} IS NOT NULL), 0)::float8`;
  const savedFor = (billingReason: string) =>
    sql`coalesce(sum(p."standardCost" - p."chargedCost") FILTER (WHERE p."standardCost" IS NOT NULL AND p."chargedCost" IS NOT NULL AND ${reason} = ${billingReason}), 0)::float8`;

  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH picked AS (
      SELECT id
      FROM ${aiUsage}
      WHERE "createdAt" < ${cutoff}
      ORDER BY "createdAt", id
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    ),
    removed AS (
      DELETE FROM ${aiUsage} u
      USING picked p
      WHERE u.id = p.id
      RETURNING u.*
    ),
    aggregated AS (
      SELECT
        to_char(${day}, 'YYYY-MM-DD') AS day,
        p.feature,
        p.provider,
        p.model,
        p.operation,
        coalesce(p."jobKind", '') AS "jobKind",
        coalesce(p."cacheStatus", '') AS "cacheStatus",
        coalesce(p."applicationCacheStatus", '') AS "applicationCacheStatus",
        p.transport,
        coalesce(sum(p."inputTokens"), 0)::bigint AS "inputTokens",
        coalesce(sum(p."outputTokens"), 0)::bigint AS "outputTokens",
        coalesce(sum(p."cacheReadTokens"), 0)::bigint AS "cacheReadTokens",
        coalesce(sum(p."cacheWriteTokens"), 0)::bigint AS "cacheWriteTokens",
        coalesce(sum(p."standardCost"), 0)::float8 AS "standardCost",
        coalesce(sum(p."chargedCost"), 0)::float8 AS "chargedCost",
        count(*) FILTER (WHERE p."standardCost" IS NULL AND NOT ${failedWithoutUsage})::int AS "standardUnpricedCount",
        count(*) FILTER (WHERE p."chargedCost" IS NULL AND NOT ${failedWithoutUsage})::int AS "chargedUnpricedCount",
        coalesce(sum(p."standardCost" - p."chargedCost") FILTER (WHERE p."standardCost" IS NOT NULL AND p."chargedCost" IS NOT NULL), 0)::float8 AS savings,
        count(*) FILTER (WHERE p."standardCost" IS NOT NULL AND p."chargedCost" IS NOT NULL)::int AS "comparedCalls",
        count(*)::int AS "callCount",
        count(*) FILTER (WHERE ${failedWithoutUsage})::int AS "failedWithoutUsageCount",
        coalesce(jsonb_agg(DISTINCT ${reason}) FILTER (WHERE ${reason} IS NOT NULL), '[]'::jsonb) AS "billingReasons",
        ${splitClass("inputTokens", "inputTokens", "input")} AS "splitInput",
        ${splitClass("cacheWriteTokens", "cacheWriteTokens", "cache_write")} AS "splitCacheWrite",
        ${splitClass("cacheReadTokens", "cacheReadTokens", "cache_read")} AS "splitCacheRead",
        ${splitClass("outputTokens", "outputTokens", "output")} AS "splitOutput",
        coalesce(sum(p."standardCost") FILTER (WHERE ${rates} IS NULL), 0)::float8 AS "unsplitCost",
        count(*) FILTER (WHERE ${rates} IS NULL AND NOT ${failedWithoutUsage})::int AS "unsplitCount",
        ${savedFor("plan")} AS "savedPlan",
        ${savedFor("subscriber_credit")} AS "savedSubscriberCredit",
        ${savedFor("cache")} AS "savedCache",
        ${savedFor("discount")} AS "savedDiscount",
        coalesce(sum(p."durationMs"), 0)::bigint AS "durationMs"
      FROM removed p
      GROUP BY
        to_char(${day}, 'YYYY-MM-DD'),
        p.feature,
        p.provider,
        p.model,
        p.operation,
        coalesce(p."jobKind", ''),
        coalesce(p."cacheStatus", ''),
        coalesce(p."applicationCacheStatus", ''),
        p.transport
    ),
    upserted AS (
      INSERT INTO "AiUsageDailyRollup" (
        day, feature, provider, model, operation, "jobKind",
        "cacheStatus", "applicationCacheStatus", transport,
        "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens",
        "standardCost", "chargedCost", "standardUnpricedCount", "chargedUnpricedCount",
        savings, "comparedCalls", "callCount", "failedWithoutUsageCount",
        "billingReasons", "splitInput", "splitCacheWrite", "splitCacheRead",
        "splitOutput", "unsplitCost", "unsplitCount", "savedPlan",
        "savedSubscriberCredit", "savedCache", "savedDiscount", "durationMs"
      )
      SELECT * FROM aggregated
      ON CONFLICT (
        day, feature, provider, model, operation, "jobKind",
        "cacheStatus", "applicationCacheStatus", transport
      ) DO UPDATE SET
        "inputTokens" = "AiUsageDailyRollup"."inputTokens" + EXCLUDED."inputTokens",
        "outputTokens" = "AiUsageDailyRollup"."outputTokens" + EXCLUDED."outputTokens",
        "cacheReadTokens" = "AiUsageDailyRollup"."cacheReadTokens" + EXCLUDED."cacheReadTokens",
        "cacheWriteTokens" = "AiUsageDailyRollup"."cacheWriteTokens" + EXCLUDED."cacheWriteTokens",
        "standardCost" = "AiUsageDailyRollup"."standardCost" + EXCLUDED."standardCost",
        "chargedCost" = "AiUsageDailyRollup"."chargedCost" + EXCLUDED."chargedCost",
        "standardUnpricedCount" = "AiUsageDailyRollup"."standardUnpricedCount" + EXCLUDED."standardUnpricedCount",
        "chargedUnpricedCount" = "AiUsageDailyRollup"."chargedUnpricedCount" + EXCLUDED."chargedUnpricedCount",
        savings = "AiUsageDailyRollup".savings + EXCLUDED.savings,
        "comparedCalls" = "AiUsageDailyRollup"."comparedCalls" + EXCLUDED."comparedCalls",
        "callCount" = "AiUsageDailyRollup"."callCount" + EXCLUDED."callCount",
        "failedWithoutUsageCount" = "AiUsageDailyRollup"."failedWithoutUsageCount" + EXCLUDED."failedWithoutUsageCount",
        "billingReasons" = coalesce(
          (
            SELECT jsonb_agg(DISTINCT r ORDER BY r)
            FROM jsonb_array_elements_text(
              "AiUsageDailyRollup"."billingReasons" || EXCLUDED."billingReasons"
            ) AS r
          ),
          '[]'::jsonb
        ),
        "splitInput" = "AiUsageDailyRollup"."splitInput" + EXCLUDED."splitInput",
        "splitCacheWrite" = "AiUsageDailyRollup"."splitCacheWrite" + EXCLUDED."splitCacheWrite",
        "splitCacheRead" = "AiUsageDailyRollup"."splitCacheRead" + EXCLUDED."splitCacheRead",
        "splitOutput" = "AiUsageDailyRollup"."splitOutput" + EXCLUDED."splitOutput",
        "unsplitCost" = "AiUsageDailyRollup"."unsplitCost" + EXCLUDED."unsplitCost",
        "unsplitCount" = "AiUsageDailyRollup"."unsplitCount" + EXCLUDED."unsplitCount",
        "savedPlan" = "AiUsageDailyRollup"."savedPlan" + EXCLUDED."savedPlan",
        "savedSubscriberCredit" = "AiUsageDailyRollup"."savedSubscriberCredit" + EXCLUDED."savedSubscriberCredit",
        "savedCache" = "AiUsageDailyRollup"."savedCache" + EXCLUDED."savedCache",
        "savedDiscount" = "AiUsageDailyRollup"."savedDiscount" + EXCLUDED."savedDiscount",
        "durationMs" = "AiUsageDailyRollup"."durationMs" + EXCLUDED."durationMs"
    )
    SELECT count(*)::int AS affected FROM removed
  `);
  const affected = rows[0]?.affected ?? 0;
  return { affected, more: affected >= batchSize };
}

/**
 * Strip bulky JSONB input payloads from completed mail_discovery (>14d),
 * failed mail_discovery (>30d), and failed ai_refresh (>30d) Runs while
 * retaining the lightweight Run rows and mail_import sources intact.
 */
export async function stripOldRunInputs(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const discoveryCutoff = new Date(
    now.getTime() - MAIL_DISCOVERY_INPUT_RETENTION_DAYS * DAY_MS,
  );
  const failedDiscoveryCutoff = new Date(
    now.getTime() - FAILED_MAIL_DISCOVERY_INPUT_RETENTION_DAYS * DAY_MS,
  );
  const failedRefreshCutoff = new Date(
    now.getTime() - FAILED_AI_REFRESH_INPUT_RETENTION_DAYS * DAY_MS,
  );
  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH targets AS (
      SELECT r.id
      FROM "Run" r
      WHERE r.input IS NOT NULL
        AND (
          (
            r.purpose = ${runPurpose.enum.mail_discovery}
            AND (
              (
                r.status = ${runStatus.enum.completed}
                AND coalesce(r."endedAt", r."createdAt") < ${discoveryCutoff}
              )
              OR (
                r.status = ${runStatus.enum.failed}
                AND coalesce(r."endedAt", r."createdAt") < ${failedDiscoveryCutoff}
              )
            )
            AND NOT EXISTS (
              SELECT 1
              FROM "Run" succ
              WHERE succ."predecessorRunId" = r.id
                AND ${notDeleted("succ")}
                AND succ."retiredAt" IS NULL
                AND NOT (succ.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)}))
            )
          )
          OR (
            r.purpose = ${runPurpose.enum.ai_refresh}
            AND r.status = ${runStatus.enum.failed}
            AND coalesce(r."endedAt", r."createdAt") < ${failedRefreshCutoff}
          )
        )
      LIMIT ${batchSize}
      FOR UPDATE OF r SKIP LOCKED
    ),
    stripped AS (
      UPDATE "Run" r
      SET input = NULL
      FROM targets t
      WHERE r.id = t.id
      RETURNING r.id
    )
    SELECT count(*)::int AS affected FROM stripped
  `);
  const affected = rows[0]?.affected ?? 0;
  return { affected, more: affected >= batchSize };
}

/**
 * Compact bulky `page` and transient coordination keys from ended
 * `mail_discovery` `Run.progress` rows older than the retention window while
 * keeping lightweight summary and provenance counters intact.
 */
export async function compactFinishedMailDiscoveryProgress(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const discoveryCutoff = new Date(
    now.getTime() - MAIL_DISCOVERY_INPUT_RETENTION_DAYS * DAY_MS,
  );
  const compactKeys = textArrayParam(MAIL_DISCOVERY_COMPACT_PROGRESS_KEYS);
  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH targets AS (
      SELECT id
      FROM "Run"
      WHERE purpose = ${runPurpose.enum.mail_discovery}
        AND status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})
        AND coalesce("endedAt", "createdAt") < ${discoveryCutoff}
        AND progress IS NOT NULL
        AND jsonb_typeof(progress) = 'object'
        AND progress ?| ${compactKeys}
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    ),
    compacted AS (
      UPDATE "Run" r
      SET progress = r.progress - ${compactKeys}
      FROM targets t
      WHERE r.id = t.id
      RETURNING r.id
    )
    SELECT count(*)::int AS affected FROM compacted
  `);
  const affected = rows[0]?.affected ?? 0;
  return { affected, more: affected >= batchSize };
}

/** Retention drains each phase before the next starts. */
const RETENTION_PHASES: readonly {
  phase: MachineryRetentionPhase;
  count: keyof RetentionCounts;
  batch: (db: Database, now: Date) => Promise<RetentionBatchOutcome>;
}[] = [
  {
    phase: "answers",
    count: "answersPruned",
    batch: (db, now) => pruneRetiredAndEphemeralAnswers(db, { now }),
  },
  {
    phase: "aiUsage",
    count: "aiUsageRolledUp",
    batch: (db, now) => rollupOldAiUsage(db, { now }),
  },
  {
    phase: "runInputs",
    count: "runInputsStripped",
    batch: (db, now) => stripOldRunInputs(db, { now }),
  },
  {
    phase: "runProgress",
    count: "runProgressCompacted",
    batch: (db, now) => compactFinishedMailDiscoveryProgress(db, { now }),
  },
];

/**
 * Run one bounded retention page across Answer, AiUsage, and Run:
 * batches of the cursor's phase loop until it drains (then the next phase
 * starts) or the wall-clock budget is spent. At least one batch always runs.
 * Without a cursor the page starts at the first phase.
 */
export async function runMachineryRetentionPage(
  db: Database,
  options: {
    now?: Date;
    cursor?: MachineryRetentionCursor | null;
    budgetMs?: number;
  } = {},
): Promise<MachineryRetentionPage> {
  const now = options.now ?? new Date();
  const deadline =
    performance.now() + (options.budgetMs ?? RETENTION_PAGE_BUDGET_MS);
  const counts: RetentionCounts = {
    answersPruned: 0,
    aiUsageRolledUp: 0,
    runInputsStripped: 0,
    runProgressCompacted: 0,
  };
  let index = Math.max(
    0,
    RETENTION_PHASES.findIndex(
      (entry) => entry.phase === options.cursor?.phase,
    ),
  );
  do {
    const entry = RETENTION_PHASES[index]!;
    const outcome = await entry.batch(db, now);
    counts[entry.count] += outcome.affected;
    if (!outcome.more) {
      index += 1;
      if (index >= RETENTION_PHASES.length)
        return { ...counts, cursor: null, more: false };
    }
  } while (performance.now() < deadline);
  return {
    ...counts,
    cursor: { phase: RETENTION_PHASES[index]!.phase },
    more: true,
  };
}
