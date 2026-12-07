import { aiUsageStatus } from "@cubby/schemas/ai";
import { askState, type ScopeInputRef } from "@cubby/schemas/kernel/machinery";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { ENDED_RUN_STATUSES } from "@cubby/schemas/run-work-progress";
import { type SQL, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
import { openScopeWorkWhere } from "~/server/db/kernel-schema";
import { aiUsage } from "~/server/db/schema";
import { answerRequestColumns } from "~/server/kernel/envelope";
import { RECORD_WAITER, RUN_WAITER } from "~/server/kernel/vocab";

const DAY_MS = 24 * 60 * 60 * 1000;

const SETTLED_ASK_RETENTION_DAYS = 14;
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

const RETIRED_ASK_FEATURES = ["entity.embedding", "run-summary"] as const;

const IMAGE_ASK_FEATURES = [
  "image.cloud",
  "image.device",
  "image.process",
  "image.process.lift",
] as const;

const RETIRED_ANSWER_FEATURES = [
  "purchase.agent-turn",
  "entity.embedding",
] as const;

export type RetentionBatchOutcome = {
  affected: number;
  more: boolean;
};

export type MachineryRetentionPage = {
  answerIdentitiesBackfilled: number;
  asksPruned: number;
  answersPruned: number;
  aiUsageRolledUp: number;
  runInputsStripped: number;
  runProgressCompacted: number;
  more: boolean;
};

/** The record link an Answer carries as `recordKey`, read from its Ask's waiters. */
const askRecordKeySql = (askId: SQL) => sql`(
  SELECT l."scopeKey" FROM "AskScope" l
  WHERE l."askId" = ${askId} AND l."scopeKind" = ${RECORD_WAITER}
  ORDER BY l."scopeKey" LIMIT 1)`;

/**
 * True while `answer` lacks request metadata its surviving `ask` still holds:
 * the declared `field` (field provenance), caller `revision` (recipe flow
 * history) or record link (`recordKey`). The Ask is kept until it is copied.
 */
const answerMetadataPendingSql = (answer: SQL, ask: SQL) => sql`(
  (${answer}.field IS NULL AND jsonb_typeof(${ask}.input->'input'->'field') = 'string')
  OR (${answer}.revision IS NULL
    AND coalesce(jsonb_typeof(${ask}.input->'input'->'revision'), 'null') <> 'null')
  OR (${answer}."recordKey" IS NULL AND EXISTS (
    SELECT 1 FROM "AskScope" l
    WHERE l."askId" = ${ask}.id AND l."scopeKind" = ${RECORD_WAITER})))`;

/**
 * Copy request identity, output revision, declared field, caller revision and
 * record link from each surviving Ask onto its Answer, so the Ask can be
 * pruned once nothing waits on it. Answers committed since `commitAnswer`
 * carried them need no backfill.
 */
export async function backfillAnswerRequestIdentity(
  db: Database,
  options: { batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const batchSize = options.batchSize ?? 500;
  const q = getDb(db);
  const { rows } = await q.execute<{
    inputHash: string;
    feature: string;
    input: unknown;
  }>(sql`
    SELECT r."inputHash", k.feature, k.input
    FROM "Answer" r
    JOIN "Ask" k ON k."inputHash" = r."inputHash"
    WHERE r."requestIdentity" IS NULL OR ${answerMetadataPendingSql(sql`r`, sql`k`)}
    LIMIT ${batchSize}
  `);
  const filled = rows.map((row) => ({
    inputHash: row.inputHash,
    ...answerRequestColumns(row.feature, row.input),
  }));
  if (filled.length)
    await q.execute(sql`
      UPDATE "Answer" r
      SET "requestIdentity" = coalesce(r."requestIdentity", f."requestIdentity"),
        "outputRevision" = coalesce(r."outputRevision", f."outputRevision"),
        field = coalesce(r.field, f.field),
        revision = coalesce(r.revision, f.revision),
        "recordKey" = coalesce(r."recordKey", ${askRecordKeySql(sql`k.id`)})
      FROM jsonb_to_recordset(${JSON.stringify(filled)}::jsonb)
          AS f("inputHash" text, "requestIdentity" text, "outputRevision" text,
            field text, revision jsonb),
        "Ask" k
      WHERE r."inputHash" = f."inputHash" AND k."inputHash" = f."inputHash"
    `);
  return { affected: filled.length, more: rows.length >= batchSize };
}

/**
 * Prune retired Ask features and settled non-image Ask rows older than the
 * retention window. An answered Ask's Answer carries its request identity and
 * output revision, so the Ask goes once nothing still needs it: no scope with
 * an open gap links or used it, no linked scope has yet to reconcile past the
 * answer, and no live Run waits on it. AskScope links cascade via FK.
 */
export async function pruneRetiredAndSettledAsks(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const cutoff = new Date(now.getTime() - SETTLED_ASK_RETENTION_DAYS * DAY_MS);
  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH open_inputs AS (
      SELECT DISTINCT entry->>'inputHash' AS hash
      FROM "ScopeState" s
      CROSS JOIN LATERAL jsonb_array_elements(s.inputs) entry
      WHERE ${openScopeWorkWhere(sql`s.gaps`, sql`s."mergedIntoKey"`)}
        AND entry->>'kind' = ${"answer" satisfies ScopeInputRef["kind"]}
    ),
    doomed AS (
      SELECT a.id
      FROM "Ask" a
      WHERE (
        (
          a.feature = ${"purchase.agent-turn"}
          AND NOT EXISTS (
            SELECT 1
            FROM "AskScope" s
            JOIN "Run" r ON r.id = s."runId"
            WHERE s."askId" = a.id
              AND s."cancelledAt" IS NULL
              AND ${notDeleted("r")}
              AND r."retiredAt" IS NULL
              AND NOT (r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)}))
          )
        )
        OR a.feature = ANY(${textArrayParam(RETIRED_ASK_FEATURES)})
        OR (
          a.feature = ${"field-suggestion"}
          AND a.state = ${askState.enum.unknown}
          AND a."createdAt" < ${cutoff}
        )
        OR (
          (a.state = ${askState.enum.answered} OR a."cancelledAt" IS NOT NULL)
          AND a."createdAt" < ${cutoff}
          AND NOT (a.feature = ANY(${textArrayParam(IMAGE_ASK_FEATURES)}))
          -- Scope history, field provenance and recipe flow history read a
          -- retained request from its Ask until the Answer carries it.
          AND NOT EXISTS (
            SELECT 1 FROM "Answer" ans
            WHERE ans."inputHash" = a."inputHash"
              AND (
                (ans."requestIdentity" IS NULL AND a.input ? ${"outputRevision"})
                OR ${answerMetadataPendingSql(sql`ans`, sql`a`)}
              )
          )
          AND NOT EXISTS (SELECT 1 FROM open_inputs o WHERE o.hash = a."inputHash")
          AND NOT EXISTS (
            SELECT 1
            FROM "AskScope" l
            LEFT JOIN "ScopeState" s
              ON (s."scopeKind", s."scopeKey") = (l."scopeKind", l."scopeKey")
            LEFT JOIN "Run" r ON r.id = l."runId"
            WHERE l."askId" = a.id
              AND (
                (s."scopeKey" IS NOT NULL
                  AND ${openScopeWorkWhere(sql`s.gaps`, sql`s."mergedIntoKey"`)})
                -- A linked scope that has not reconciled since the Answer, or a live Run.
                OR (l."cancelledAt" IS NULL AND (
                  (l."scopeKind" <> ${RUN_WAITER} AND s."scopeKey" IS NOT NULL AND (
                    s."reconciledAt" IS NULL
                    OR s."reconciledAt" < coalesce(a."answeredAt", a."updatedAt")
                  ))
                  OR (r.id IS NOT NULL AND ${notDeleted("r")}
                    AND r."retiredAt" IS NULL
                    AND NOT (r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})))
                ))
              )
          )
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM "ImageProcessingJob" j
        WHERE j."askId" = a.id AND ${notDeleted("j")}
      )
      LIMIT ${batchSize}
      FOR UPDATE OF a SKIP LOCKED
    ),
    removed AS (
      DELETE FROM "Ask" a
      USING doomed d
      WHERE a.id = d.id
      RETURNING a.id
    )
    SELECT count(*)::int AS affected FROM removed
  `);
  const affected = rows[0]?.affected ?? 0;
  return { affected, more: affected >= batchSize };
}

/**
 * Prune retired Answer features (purchase.agent-turn, entity.embedding,
 * legacy:*) and expired ephemeral semantic-query cache rows while preserving
 * live content-addressed answers cited by ScopeState.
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

/** Run one bounded retention page across Ask, Answer, AiUsage, and Run. */
export async function runMachineryRetentionPage(
  db: Database,
  options: { now?: Date } = {},
): Promise<MachineryRetentionPage> {
  const identities = await backfillAnswerRequestIdentity(db);
  const asks = await pruneRetiredAndSettledAsks(db, options);
  const answers = await pruneRetiredAndEphemeralAnswers(db, options);
  const usage = await rollupOldAiUsage(db, options);
  const runs = await stripOldRunInputs(db, options);
  const progress = await compactFinishedMailDiscoveryProgress(db, options);
  return {
    answerIdentitiesBackfilled: identities.affected,
    asksPruned: asks.affected,
    answersPruned: answers.affected,
    aiUsageRolledUp: usage.affected,
    runInputsStripped: runs.affected,
    runProgressCompacted: progress.affected,
    more:
      identities.more ||
      asks.more ||
      answers.more ||
      usage.more ||
      runs.more ||
      progress.more,
  };
}
