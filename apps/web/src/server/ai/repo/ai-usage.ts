import {
  type AiUsageRecentFilters,
  type AiUsageRecentInput,
  aiUsageStatus,
} from "@cubby/schemas/ai";
import type { RunId } from "@cubby/schemas/identifiers";
import {
  imageProcessingAttemptState,
  imageProcessingJobKind,
} from "@cubby/schemas/image-processing";
import { photoRunProcessor } from "@cubby/schemas/photo-run-input";
import {
  type AiCostEvidence,
  aiCostEvidenceSchema,
} from "@cubby/schemas/values/ai/pricing";
import {
  type AnyColumn,
  type SQL,
  and,
  desc,
  eq,
  ilike,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { imageExecutionReceipts } from "~/domains/image-processing/server/repo/execution-receipts";
import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { ilikeContains, notDeleted } from "~/server/db/helpers/predicates";
import {
  householdDayRangeConditions,
  householdDaySql,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import { aiUsage, aiUsageDailyRollup } from "~/server/db/schema";
import { jsonCursor } from "~/server/lib/json-cursor";

/**
 * A failed call that reported no tokens had nothing to price: it is counted
 * separately rather than as an unpriced call.
 */
const failedWithoutUsage = sql`(${aiUsage.status} = ${aiUsageStatus.enum.failed} and ${aiUsage.inputTokens} is null and ${aiUsage.outputTokens} is null and ${aiUsage.cacheReadTokens} is null and ${aiUsage.cacheWriteTokens} is null)`;

/**
 * What a charge-only reader needs. A list of Runs sums thousands of calls per
 * Run, so it must not pay for the evidence and standard-price aggregates
 * `aiCostSummarySql` adds.
 */
export function aiChargedCostSql(
  charged: SQL | typeof aiUsage.chargedCost = aiUsage.chargedCost,
) {
  return {
    chargedCost: sql<number>`coalesce(sum(${charged}), 0)`,
    chargedUnpricedCount: sql<number>`(count(${aiUsage.id}) filter (where ${charged} is null and not ${failedWithoutUsage}))::int`,
  };
}

export function aiCostSummarySql(
  charged: SQL | typeof aiUsage.chargedCost = aiUsage.chargedCost,
  standard: SQL | typeof aiUsage.standardCost = aiUsage.standardCost,
) {
  return {
    ...aiChargedCostSql(charged),
    standardCost: sql<number>`coalesce(sum(${standard}), 0)`,
    standardUnpricedCount: sql<number>`(count(${aiUsage.id}) filter (where ${standard} is null and not ${failedWithoutUsage}))::int`,
    savings: sql<number>`coalesce(sum(${standard} - ${charged}) filter (where ${standard} is not null and ${charged} is not null), 0)`,
    comparedCalls: sql<number>`(count(${aiUsage.id}) filter (where ${standard} is not null and ${charged} is not null))::int`,
    count: sql<number>`count(${aiUsage.id})::int`,
    failedWithoutUsageCount: sql<number>`(count(${aiUsage.id}) filter (where ${failedWithoutUsage}))::int`,
    billingReasons: sql<
      AiCostEvidence["billingReason"][]
    >`coalesce(jsonb_agg(distinct ${aiUsage.costEvidence}->>'billingReason') filter (where ${aiUsage.costEvidence}->>'billingReason' is not null), '[]'::jsonb)`,
  };
}

function recentFilterConditions(filters: AiUsageRecentFilters = {}) {
  const pattern = filters.query ? ilikeContains(filters.query) : null;
  return [
    filters.transport ? eq(aiUsage.transport, filters.transport) : undefined,
    filters.status ? eq(aiUsage.status, filters.status) : undefined,
    filters.provider ? eq(aiUsage.provider, filters.provider) : undefined,
    filters.model ? eq(aiUsage.model, filters.model) : undefined,
    filters.feature ? eq(aiUsage.feature, filters.feature) : undefined,
    pattern
      ? or(
          ilike(aiUsage.feature, pattern),
          ilike(aiUsage.model, pattern),
          ilike(aiUsage.operation, pattern),
        )
      : undefined,
  ];
}

/** Full-history filter choices, independent of summary windows and row limits. */
export async function listAiUsageFilterOptions(db: Database) {
  const database = getDb(db);
  const sorted = (values: readonly string[]) =>
    [...new Set(values)].sort((a, b) => a.localeCompare(b));
  const [
    features,
    models,
    providers,
    rollupFeatures,
    rollupModels,
    rollupProviders,
  ] = await Promise.all([
    database.selectDistinct({ feature: aiUsage.feature }).from(aiUsage),
    database.selectDistinct({ model: aiUsage.model }).from(aiUsage),
    // Newest provider per model, then the distinct set. (model, createdAt) is indexed.
    database.execute<{ provider: string }>(sql`
      SELECT DISTINCT provider FROM (
        SELECT DISTINCT ON (${aiUsage.model}) ${aiUsage.provider} AS provider
        FROM ${aiUsage}
        ORDER BY ${aiUsage.model}, ${aiUsage.createdAt} DESC
      ) model_provider
    `),
    database
      .selectDistinct({ feature: aiUsageDailyRollup.feature })
      .from(aiUsageDailyRollup),
    database
      .selectDistinct({ model: aiUsageDailyRollup.model })
      .from(aiUsageDailyRollup),
    database
      .selectDistinct({ provider: aiUsageDailyRollup.provider })
      .from(aiUsageDailyRollup),
  ]);
  return {
    provider: sorted([
      ...providers.rows.map((row) => row.provider),
      ...rollupProviders.map((row) => row.provider),
    ]),
    model: sorted([
      ...models.map((row) => row.model),
      ...rollupModels.map((row) => row.model),
    ]),
    feature: sorted([
      ...features.map((row) => row.feature),
      ...rollupFeatures.map((row) => row.feature),
    ]),
  };
}

/** The newest calls matching `filters`; filters apply before `limit`. */
export async function listRecentAiUsage(
  db: Database,
  input: AiUsageRecentInput,
) {
  const rows = await getDb(db)
    .select({
      id: aiUsage.id,
      feature: aiUsage.feature,
      provider: aiUsage.provider,
      model: aiUsage.model,
      operation: aiUsage.operation,
      jobKind: aiUsage.jobKind,
      jobId: aiUsage.jobId,
      inputTokens: aiUsage.inputTokens,
      outputTokens: aiUsage.outputTokens,
      cacheReadTokens: aiUsage.cacheReadTokens,
      cacheWriteTokens: aiUsage.cacheWriteTokens,
      attempt: aiUsage.attempt,
      status: aiUsage.status,
      gatewayLogId: aiUsage.gatewayLogId,
      standardCost: aiUsage.standardCost,
      costEvidence: aiUsage.costEvidence,
      chargedCost: aiUsage.chargedCost,
      durationMs: aiUsage.durationMs,
      cacheStatus: aiUsage.cacheStatus,
      applicationCacheStatus: aiUsage.applicationCacheStatus,
      transport: aiUsage.transport,
      entityKind: aiUsage.entityKind,
      entityId: aiUsage.entityId,
      createdAt: aiUsage.createdAt,
    })
    .from(aiUsage)
    .where(and(...recentFilterConditions(input.filters)))
    .orderBy(desc(aiUsage.createdAt), desc(aiUsage.id))
    .limit(input.limit);

  return rows;
}

const BILLING_REASONS = aiCostEvidenceSchema.shape.billingReason.options;

const summaryRow = z.object({
  day: z.string(),
  feature: z.string(),
  provider: z.string(),
  model: z.string(),
  operation: z.string(),
  jobKind: z.string().nullable(),
  jobId: z.string().nullable(),
  cacheStatus: z.enum(["hit", "miss", "none"]).nullable(),
  applicationCacheStatus: z.enum(["hit", "miss", "none"]).nullable(),
  transport: z.enum(["gateway", "chatgpt", "direct", "cache", "unknown"]),
  inputTokens: z.coerce.number(),
  outputTokens: z.coerce.number(),
  cacheReadTokens: z.coerce.number(),
  cacheWriteTokens: z.coerce.number(),
  standardCost: z.coerce.number(),
  chargedCost: z.coerce.number(),
  standardUnpricedCount: z.coerce.number(),
  chargedUnpricedCount: z.coerce.number(),
  savings: z.coerce.number(),
  comparedCalls: z.coerce.number(),
  count: z.coerce.number(),
  failedWithoutUsageCount: z.coerce.number(),
  reasons: z.array(z.boolean().nullable()),
  splitInput: z.coerce.number(),
  splitCacheWrite: z.coerce.number(),
  splitCacheRead: z.coerce.number(),
  splitOutput: z.coerce.number(),
  unsplitCost: z.coerce.number(),
  unsplitCount: z.coerce.number(),
  savedPlan: z.coerce.number(),
  savedSubscriberCredit: z.coerce.number(),
  savedCache: z.coerce.number(),
  savedDiscount: z.coerce.number(),
  durationMs: z.coerce.number(),
});

const usageRates = sql`${aiUsage.costEvidence}#>'{standard,pricingSnapshot,rates}'`;
const usageAvoided = sql`${aiUsage.costEvidence}->'avoidedUsage'`;
const usageReason = sql`${aiUsage.costEvidence}->>'billingReason'`;

/**
 * Usage per household day and call shape. Group keys stay scalars. Rate and
 * avoided JSON is read inside each aggregate, not carried through a CTE, so
 * the hash does not spill those documents to disk.
 */
export async function summarizeAiUsage(
  db: Database,
  days: number,
  groupBy: "by_feature" | "by_job" = "by_feature",
  endDay?: string,
) {
  const sinceDay = endDay ? shiftPlainDate(endDay, 1 - days) : undefined;
  const since = sinceDay
    ? householdDateTime(sinceDay)
    : new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const [, liveEnd] = householdDayRangeConditions(
    aiUsage.createdAt,
    undefined,
    endDay,
  );
  // One row per job multiplies a long window's rows by its job count.
  const byJob = groupBy === "by_job";
  const day = householdDaySql(aiUsage.createdAt);
  const jobId = byJob ? aiUsage.jobId : sql`NULL::text`;
  const liveSelect = sql`
    SELECT
      to_char(${day}, 'YYYY-MM-DD') AS "day",
      ${aiUsage.feature} AS "feature",
      ${aiUsage.provider} AS "provider",
      ${aiUsage.model} AS "model",
      ${aiUsage.operation} AS "operation",
      ${aiUsage.jobKind} AS "jobKind",
      ${jobId} AS "jobId",
      ${aiUsage.cacheStatus} AS "cacheStatus",
      ${aiUsage.applicationCacheStatus} AS "applicationCacheStatus",
      ${aiUsage.transport} AS "transport",
      coalesce(sum(${aiUsage.inputTokens}), 0)::bigint AS "inputTokens",
      coalesce(sum(${aiUsage.outputTokens}), 0)::bigint AS "outputTokens",
      coalesce(sum(${aiUsage.cacheReadTokens}), 0)::bigint AS "cacheReadTokens",
      coalesce(sum(${aiUsage.cacheWriteTokens}), 0)::bigint AS "cacheWriteTokens",
      coalesce(sum(${aiUsage.standardCost}), 0)::float8 AS "standardCost",
      coalesce(sum(${aiUsage.chargedCost}), 0)::float8 AS "chargedCost",
      count(*) FILTER (WHERE ${aiUsage.standardCost} IS NULL AND NOT ${failedWithoutUsage}) AS "standardUnpricedCount",
      count(*) FILTER (WHERE ${aiUsage.chargedCost} IS NULL AND NOT ${failedWithoutUsage}) AS "chargedUnpricedCount",
      coalesce(sum(${aiUsage.standardCost} - ${aiUsage.chargedCost}) FILTER (WHERE ${aiUsage.standardCost} IS NOT NULL AND ${aiUsage.chargedCost} IS NOT NULL), 0)::float8 AS "savings",
      count(*) FILTER (WHERE ${aiUsage.standardCost} IS NOT NULL AND ${aiUsage.chargedCost} IS NOT NULL) AS "comparedCalls",
      count(*) AS "count",
      count(*) FILTER (WHERE ${failedWithoutUsage}) AS "failedWithoutUsageCount",
      ARRAY[${sql.join(
        BILLING_REASONS.map(
          (reason) => sql`bool_or(${usageReason} = ${reason})`,
        ),
        sql`, `,
      )}] AS "reasons",
      ${splitClass(aiUsage.inputTokens, "inputTokens", "input")} AS "splitInput",
      ${splitClass(aiUsage.cacheWriteTokens, "cacheWriteTokens", "cache_write")} AS "splitCacheWrite",
      ${splitClass(aiUsage.cacheReadTokens, "cacheReadTokens", "cache_read")} AS "splitCacheRead",
      ${splitClass(aiUsage.outputTokens, "outputTokens", "output")} AS "splitOutput",
      coalesce(sum(${aiUsage.standardCost}) FILTER (WHERE ${usageRates} IS NULL), 0)::float8 AS "unsplitCost",
      count(*) FILTER (WHERE ${usageRates} IS NULL AND NOT ${failedWithoutUsage}) AS "unsplitCount",
      ${savedFor("plan")} AS "savedPlan",
      ${savedFor("subscriber_credit")} AS "savedSubscriberCredit",
      ${savedFor("cache")} AS "savedCache",
      ${savedFor("discount")} AS "savedDiscount",
      coalesce(sum(${aiUsage.durationMs}), 0)::bigint AS "durationMs"
    FROM ${aiUsage}
    WHERE ${aiUsage.createdAt} >= ${since}${liveEnd ? sql` AND ${liveEnd}` : sql``}
    GROUP BY ${day}, ${aiUsage.feature}, ${aiUsage.provider}, ${aiUsage.model},
      ${aiUsage.operation}, ${aiUsage.jobKind}, ${jobId}, ${aiUsage.cacheStatus},
      ${aiUsage.applicationCacheStatus}, ${aiUsage.transport}
  `;
  const result = await getDb(db).execute<z.input<typeof summaryRow>>(
    byJob
      ? sql`${liveSelect} ORDER BY "day" DESC, "feature", "model"`
      : sql`
        WITH combined AS (
          ${liveSelect}
          UNION ALL
          SELECT
            ${aiUsageDailyRollup.day} AS "day",
            ${aiUsageDailyRollup.feature} AS "feature",
            ${aiUsageDailyRollup.provider} AS "provider",
            ${aiUsageDailyRollup.model} AS "model",
            ${aiUsageDailyRollup.operation} AS "operation",
            nullif(${aiUsageDailyRollup.jobKind}, '') AS "jobKind",
            NULL::text AS "jobId",
            nullif(${aiUsageDailyRollup.cacheStatus}, '') AS "cacheStatus",
            nullif(${aiUsageDailyRollup.applicationCacheStatus}, '') AS "applicationCacheStatus",
            ${aiUsageDailyRollup.transport} AS "transport",
            ${aiUsageDailyRollup.inputTokens}::bigint AS "inputTokens",
            ${aiUsageDailyRollup.outputTokens}::bigint AS "outputTokens",
            ${aiUsageDailyRollup.cacheReadTokens}::bigint AS "cacheReadTokens",
            ${aiUsageDailyRollup.cacheWriteTokens}::bigint AS "cacheWriteTokens",
            ${aiUsageDailyRollup.standardCost}::float8 AS "standardCost",
            ${aiUsageDailyRollup.chargedCost}::float8 AS "chargedCost",
            ${aiUsageDailyRollup.standardUnpricedCount}::bigint AS "standardUnpricedCount",
            ${aiUsageDailyRollup.chargedUnpricedCount}::bigint AS "chargedUnpricedCount",
            ${aiUsageDailyRollup.savings}::float8 AS "savings",
            ${aiUsageDailyRollup.comparedCalls}::bigint AS "comparedCalls",
            ${aiUsageDailyRollup.callCount}::bigint AS "count",
            ${aiUsageDailyRollup.failedWithoutUsageCount}::bigint AS "failedWithoutUsageCount",
            ARRAY[${sql.join(
              BILLING_REASONS.map(
                (reason) =>
                  sql`${aiUsageDailyRollup.billingReasons} ? ${reason}`,
              ),
              sql`, `,
            )}] AS "reasons",
            ${aiUsageDailyRollup.splitInput}::float8 AS "splitInput",
            ${aiUsageDailyRollup.splitCacheWrite}::float8 AS "splitCacheWrite",
            ${aiUsageDailyRollup.splitCacheRead}::float8 AS "splitCacheRead",
            ${aiUsageDailyRollup.splitOutput}::float8 AS "splitOutput",
            ${aiUsageDailyRollup.unsplitCost}::float8 AS "unsplitCost",
            ${aiUsageDailyRollup.unsplitCount}::bigint AS "unsplitCount",
            ${aiUsageDailyRollup.savedPlan}::float8 AS "savedPlan",
            ${aiUsageDailyRollup.savedSubscriberCredit}::float8 AS "savedSubscriberCredit",
            ${aiUsageDailyRollup.savedCache}::float8 AS "savedCache",
            ${aiUsageDailyRollup.savedDiscount}::float8 AS "savedDiscount",
            ${aiUsageDailyRollup.durationMs}::bigint AS "durationMs"
          FROM ${aiUsageDailyRollup}
          WHERE ${aiUsageDailyRollup.day} >= ${sinceDay ?? householdLocalDate(since)}
            ${endDay ? sql`AND ${aiUsageDailyRollup.day} <= ${endDay}` : sql``}
        )
        SELECT
          "day", "feature", "provider", "model", "operation", "jobKind", "jobId",
          "cacheStatus", "applicationCacheStatus", "transport",
          sum("inputTokens")::bigint AS "inputTokens",
          sum("outputTokens")::bigint AS "outputTokens",
          sum("cacheReadTokens")::bigint AS "cacheReadTokens",
          sum("cacheWriteTokens")::bigint AS "cacheWriteTokens",
          sum("standardCost")::float8 AS "standardCost",
          sum("chargedCost")::float8 AS "chargedCost",
          sum("standardUnpricedCount")::bigint AS "standardUnpricedCount",
          sum("chargedUnpricedCount")::bigint AS "chargedUnpricedCount",
          sum("savings")::float8 AS "savings",
          sum("comparedCalls")::bigint AS "comparedCalls",
          sum("count")::bigint AS "count",
          sum("failedWithoutUsageCount")::bigint AS "failedWithoutUsageCount",
          ARRAY[${sql.join(
            BILLING_REASONS.map(
              (_, index) => sql`bool_or("reasons"[${index + 1}])`,
            ),
            sql`, `,
          )}] AS "reasons",
          sum("splitInput")::float8 AS "splitInput",
          sum("splitCacheWrite")::float8 AS "splitCacheWrite",
          sum("splitCacheRead")::float8 AS "splitCacheRead",
          sum("splitOutput")::float8 AS "splitOutput",
          sum("unsplitCost")::float8 AS "unsplitCost",
          sum("unsplitCount")::bigint AS "unsplitCount",
          sum("savedPlan")::float8 AS "savedPlan",
          sum("savedSubscriberCredit")::float8 AS "savedSubscriberCredit",
          sum("savedCache")::float8 AS "savedCache",
          sum("savedDiscount")::float8 AS "savedDiscount",
          sum("durationMs")::bigint AS "durationMs"
        FROM combined
        GROUP BY "day", "feature", "provider", "model", "operation", "jobKind",
          "jobId", "cacheStatus", "applicationCacheStatus", "transport"
        ORDER BY "day" DESC, "feature", "model"
      `,
  );
  return z
    .array(summaryRow)
    .parse(result.rows)
    .map(
      ({
        reasons,
        splitInput,
        splitCacheWrite,
        splitCacheRead,
        splitOutput,
        unsplitCost,
        unsplitCount,
        savedPlan,
        savedSubscriberCredit,
        savedCache,
        savedDiscount,
        ...row
      }) => ({
        ...row,
        billingReasons: BILLING_REASONS.filter((_, index) => reasons[index]),
        standardCostSplit: {
          input: splitInput,
          cacheWrite: splitCacheWrite,
          cacheRead: splitCacheRead,
          output: splitOutput,
          unsplitCost,
          unsplitCount,
        },
        savingsByReason: {
          plan: savedPlan,
          subscriberCredit: savedSubscriberCredit,
          cache: savedCache,
          discount: savedDiscount,
        },
      }),
    );
}

/** One token class's standard cost from each row's own rate snapshot. */
function splitClass(
  column: AnyColumn,
  avoidedKey: string,
  rate: "input" | "cache_write" | "cache_read" | "output",
) {
  return sql`coalesce(sum(coalesce(CASE WHEN ${usageAvoided} IS NOT NULL THEN (${usageAvoided}->>${avoidedKey})::numeric ELSE ${column} END, 0) * coalesce((${usageRates}->>${rate})::numeric, 0) / 1000000) FILTER (WHERE ${usageRates} IS NOT NULL), 0)::float8`;
}

const savedFor = (reason: AiCostEvidence["billingReason"]) =>
  sql`coalesce(sum(${aiUsage.standardCost} - ${aiUsage.chargedCost}) FILTER (WHERE ${aiUsage.standardCost} IS NOT NULL AND ${aiUsage.chargedCost} IS NOT NULL AND ${usageReason} = ${reason}), 0)::float8`;

const runUsageCursor = jsonCursor(
  z.object({ createdAt: z.iso.datetime(), id: z.uuid() }),
  { invalid: "Invalid AI usage cursor" },
);

/**
 * Recorded calls attributed to a Run, its descendants and their image jobs.
 * Indexed membership sets deduplicate calls carrying both run and job lineage.
 */
export async function listAiUsageForRun(
  db: Database,
  runId: RunId,
  options: {
    cursor?: string | null;
    limit?: number;
    includeTimeline?: boolean;
  } = {},
) {
  const limit = z
    .number()
    .int()
    .min(1)
    .max(100)
    .parse(options.limit ?? 25);
  const cursor = options.cursor ? runUsageCursor.decode(options.cursor) : null;
  const database = getDb(db);
  const scope = sql`WITH RECURSIVE run_scope(id) AS (
    SELECT id FROM "Run" WHERE id = ${runId} AND ${notDeleted("Run")}
    UNION SELECT child.id FROM "Run" child JOIN run_scope parent ON child."parentRunId" = parent.id
      WHERE ${notDeleted("child")}
  ) SELECT id FROM run_scope`;
  // Resolve once: recursive row-count estimates can otherwise turn even the
  // independent membership union into scans of unrelated household history.
  const scopedRuns = await database.execute<{ id: RunId }>(scope);
  const runIds = scopedRuns.rows.map(({ id }) => id);
  // Correlating job membership under an OR re-scans jobs for every unrelated
  // usage row. Build the ID set through run/job indexes first; UNION preserves
  // one contribution when both lineage paths reach the same call.
  const attributed = sql`${aiUsage.id} IN (
    WITH scoped_jobs AS (
      SELECT j.id, j.kind, j."askId" FROM "ImageProcessingJob" j
      WHERE j."runId" = ANY(${uuidArrayParam(runIds)}) AND ${notDeleted("j")}
    )
    SELECT u.id FROM "AiUsage" u
      WHERE u."runId" = ANY(${uuidArrayParam(runIds)})
    UNION
    SELECT u.id FROM scoped_jobs j JOIN "AiUsage" u
      ON u."jobKind" = j.kind AND u."jobId" = j.id::text
    UNION
    SELECT u.id FROM scoped_jobs j
      JOIN "Answer" a ON a."askId" = ANY(ARRAY[j."askId", j.id])
      JOIN "AiUsage" u ON u."jobKind"='image_processing_attempt' AND u."jobId"=a."claimToken"::text
  )`;
  const externalCoverage = sql`EXISTS (SELECT 1 FROM "Run" r
    WHERE r.id = ANY(${uuidArrayParam(runIds)}) AND ${notDeleted("r")} AND r.input->>${"processor"} = ${photoRunProcessor.enum.external})`;
  const missingImageCoverage = (allowDeviceCharge: boolean) => sql`EXISTS (
    SELECT 1 FROM "ImageProcessingJob" j
    WHERE ${notDeleted("j")} AND j."runId" = ANY(${uuidArrayParam(runIds)}) AND (
      (NOT EXISTS (SELECT 1 FROM (SELECT * FROM ${imageExecutionReceipts}) a WHERE a."jobId" = j.id)
        AND NOT EXISTS (SELECT 1 FROM "AiUsage" u WHERE u."jobKind" = j.kind AND u."jobId" = j.id::text))
      OR EXISTS (SELECT 1 FROM (SELECT * FROM ${imageExecutionReceipts}) a WHERE a."jobId" = j.id
        AND NOT coalesce(${allowDeviceCharge} AND a.executor->>${"kind"} = ${"device"} AND a.state IN (${imageProcessingAttemptState.enum.ready}, ${imageProcessingAttemptState.enum.skipped}), false)
        AND NOT EXISTS (SELECT 1 FROM "AiUsage" u WHERE (
          (u."jobKind" = 'image_processing_attempt' AND u."jobId" = a.id::text)
          OR (u."jobKind" = j.kind AND u."jobId" = j.id::text AND u.attempt = a.number)))))
  )`;
  const answerCost = (standard: boolean) => sql<
    number | null
  >`CASE WHEN ${aiUsage.jobKind} IN ('image_processing_attempt',${imageProcessingJobKind.enum.describe_image},${imageProcessingJobKind.enum.identify_image},${imageProcessingJobKind.enum.subject_lift}) THEN (
    SELECT CASE WHEN ${aiUsage.id}=(
      SELECT u.id FROM "AiUsage" u
      WHERE u."jobId"=a."claimToken"::text
        OR (a.raw::jsonb->>'includesJobCost'='true' AND EXISTS (
          SELECT 1 FROM "ImageProcessingJob" j
          WHERE j.id::text = u."jobId" AND a."askId" = ANY(ARRAY[j."askId", j.id]) AND ${notDeleted("j")}
        ))
      ORDER BY u."createdAt" DESC, u.id DESC LIMIT 1
    )
      THEN ${standard ? sql`coalesce((a.raw::jsonb->>'standardCostMicros')::double precision,a."costMicros"::double precision)/1000000` : sql`a."costMicros"::double precision/1000000`} ELSE 0 END
    FROM "Answer" a
    WHERE a.feature IN ('image.cloud', 'image.device', 'image.process', 'image.process.lift')
      AND (
        a."claimToken"::text=${aiUsage.jobId}
        OR (a.raw::jsonb->>'includesJobCost'='true' AND EXISTS (
          SELECT 1 FROM "ImageProcessingJob" j
          WHERE j.id::text = ${aiUsage.jobId} AND a."askId" = ANY(ARRAY[j."askId", j.id]) AND ${notDeleted("j")}
        ))
      )
    LIMIT 1
  ) ELSE ${standard ? aiUsage.standardCost : aiUsage.chargedCost} END`;
  const charged = answerCost(false),
    standard = answerCost(true);
  const tokenSum = (column: AnyColumn) =>
    sql<number>`coalesce(sum(${column}), 0)::int`;
  // Bucket by call order so idle stretches consume no samples. Pin each
  // increment to the last call in its group to avoid counting future work.
  const calls = database
    .select({
      bucket:
        sql<number>`ntile(256) over (order by ${aiUsage.createdAt}, ${aiUsage.id})`.as(
          "bucket",
        ),
      at: aiUsage.createdAt,
      input: aiUsage.inputTokens,
      output: aiUsage.outputTokens,
      read: aiUsage.cacheReadTokens,
      write: aiUsage.cacheWriteTokens,
      charge: charged.as("charge"),
      failedWithoutUsage: failedWithoutUsage.as("failed_without_usage"),
    })
    .from(aiUsage)
    .where(attributed)
    .as("calls");
  // SUM ignores NULL, so one unmeasured call would otherwise disappear from a
  // mixed bucket. A failed call with no usage contributes zero instead.
  const timelineTokenSum = (tokens: AnyColumn | SQL) => sql<number | null>`
    case when count(*) filter (where ${tokens} is null and not ${calls.failedWithoutUsage}) = 0
      then sum(coalesce(${tokens}, 0))::int end`;
  const [totals, rows, coverage, tokensByModel, timeline] = await Promise.all([
    database
      .select({
        ...aiCostSummarySql(charged, standard),
      })
      .from(aiUsage)
      .where(and(attributed)),
    database
      .select({
        id: aiUsage.id,
        createdAt: aiUsage.createdAt,
        feature: aiUsage.feature,
        operation: aiUsage.operation,
        provider: aiUsage.provider,
        model: aiUsage.model,
        inputTokens: aiUsage.inputTokens,
        outputTokens: aiUsage.outputTokens,
        cacheReadTokens: aiUsage.cacheReadTokens,
        cacheWriteTokens: aiUsage.cacheWriteTokens,
        attempt: aiUsage.attempt,
        status: aiUsage.status,
        gatewayLogId: aiUsage.gatewayLogId,
        cacheStatus: aiUsage.cacheStatus,
        applicationCacheStatus: aiUsage.applicationCacheStatus,
        transport: aiUsage.transport,
        durationMs: aiUsage.durationMs,
        standardCost: standard,
        costEvidence: aiUsage.costEvidence,
        chargedCost: charged,
      })
      .from(aiUsage)
      .where(
        and(
          attributed,
          cursor
            ? or(
                lt(aiUsage.createdAt, new Date(cursor.createdAt)),
                and(
                  eq(aiUsage.createdAt, new Date(cursor.createdAt)),
                  lt(aiUsage.id, cursor.id),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(aiUsage.createdAt), desc(aiUsage.id))
      .limit(limit + 1),
    database.execute<{
      chargedIncomplete: boolean;
      standardIncomplete: boolean;
    }>(
      sql`SELECT
      (${externalCoverage} OR ${missingImageCoverage(true)}) AS "chargedIncomplete",
      (${externalCoverage} OR ${missingImageCoverage(false)}) AS "standardIncomplete"`,
      "objects",
    ),
    database
      .select({
        feature: aiUsage.feature,
        provider: aiUsage.provider,
        model: aiUsage.model,
        ...aiChargedCostSql(charged),
        inputTokens: tokenSum(aiUsage.inputTokens),
        outputTokens: tokenSum(aiUsage.outputTokens),
        cacheReadTokens: tokenSum(aiUsage.cacheReadTokens),
        cacheWriteTokens: tokenSum(aiUsage.cacheWriteTokens),
      })
      .from(aiUsage)
      .where(and(attributed))
      .groupBy(aiUsage.feature, aiUsage.provider, aiUsage.model)
      .orderBy(aiUsage.feature, aiUsage.provider, aiUsage.model),
    options.includeTimeline
      ? database
          .select({
            atMs: sql<number>`floor(extract(epoch from max(${calls.at})) * 1000)::float8`,
            calls: sql<number>`count(*)::int`,
            inputTokens: timelineTokenSum(calls.input),
            outputTokens: timelineTokenSum(calls.output),
            cacheReadTokens: timelineTokenSum(
              sql`case when ${calls.input} is not null then coalesce(${calls.read}, 0) else ${calls.read} end`,
            ),
            cacheWriteTokens: timelineTokenSum(
              sql`case when ${calls.input} is not null then coalesce(${calls.write}, 0) else ${calls.write} end`,
            ),
            chargedCost: sql<number>`coalesce(sum(${calls.charge}), 0)`,
            chargedUnpricedCount: sql<number>`count(*) filter (where ${calls.charge} is null and not ${calls.failedWithoutUsage})::int`,
          })
          .from(calls)
          .groupBy(calls.bucket)
          .orderBy(calls.bucket)
      : undefined,
  ]);
  const records = rows.slice(0, limit);
  const last = records.at(-1);
  return {
    ...(totals[0] ?? {
      standardCost: 0,
      chargedCost: 0,
      standardUnpricedCount: 0,
      chargedUnpricedCount: 0,
      savings: 0,
      comparedCalls: 0,
      count: 0,
      failedWithoutUsageCount: 0,
      billingReasons: [],
    }),
    chargedComplete:
      !coverage[0]?.chargedIncomplete &&
      (totals[0]?.chargedUnpricedCount ?? 0) === 0,
    standardComplete:
      !coverage[0]?.standardIncomplete &&
      (totals[0]?.standardUnpricedCount ?? 0) === 0,
    records,
    tokensByModel,
    ...(timeline && { timeline }),
    nextCursor:
      rows.length > limit && last
        ? runUsageCursor.encode({
            createdAt: last.createdAt.toISOString(),
            id: last.id,
          })
        : null,
  };
}
