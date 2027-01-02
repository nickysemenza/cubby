import {
  type AiLadderRungHealth,
  type AiRunUsageBenchmarkRow,
  type AiUsageRecentFilters,
  type AiUsageRecentInput,
  aiUsageStatus,
} from "@cubby/schemas/ai";
import type { RunId } from "@cubby/schemas/identifiers";
import { imageProcessingAttemptState } from "@cubby/schemas/image-processing";
import { photoRunProcessor } from "@cubby/schemas/photo-run-input";
import { runPurpose } from "@cubby/schemas/run-fields";
import { aiUsageTransport } from "@cubby/schemas/telemetry";
import { AI_LADDERS } from "@cubby/schemas/values/ai/ladders";
import { supportedChatModelSchema } from "@cubby/schemas/values/ai/models";
import {
  aiCostEvidenceSchema,
  type AiCostEvidence,
} from "@cubby/schemas/values/ai/pricing";
import {
  type AnyColumn,
  type SQL,
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  not,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { imageExecutionReceiptsForJobs } from "~/domains/image-processing/server/repo/execution-receipts";
import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { ilikeContains, notDeleted } from "~/server/db/helpers/predicates";
import {
  householdDayRangeConditions,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import { aiUsage, aiUsageDailyRollup, run } from "~/server/db/schema";
import { jsonCursor } from "~/server/lib/json-cursor";

import {
  AI_USAGE_BILLING_REASONS,
  aiUsageRaw as u,
  aiUsageRawDay,
  aiUsageRawMetricsSql,
  failedWithoutUsageSql,
} from "./ai-usage-aggregation";

const failedWithoutUsage = failedWithoutUsageSql(aiUsage);

/**
 * What a charge-only reader needs. A list of Runs sums thousands of calls per
 * Run, so it must not pay for the evidence and standard-price aggregates
 * `aiCostSummarySql` adds.
 */
export function aiChargedCostSql() {
  const charged = aiUsage.chargedCost;
  return {
    chargedCost: sql<number>`coalesce(sum(${charged}), 0)`,
    chargedUnpricedCount: sql<number>`(count(${aiUsage.id}) filter (where ${charged} is null and not ${failedWithoutUsage}))::int`,
  };
}

export function aiCostSummarySql() {
  const charged = aiUsage.chargedCost;
  const standard = aiUsage.standardCost;
  return {
    ...aiChargedCostSql(),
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
    filters.rung
      ? sql`${ladderRungIdSql(aiUsage)} = ${filters.rung}`
      : undefined,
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
    database.selectDistinct({ provider: aiUsage.provider }).from(aiUsage),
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
      ...providers.map((row) => row.provider),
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
    u.createdAt,
    undefined,
    endDay,
  );
  // One row per job multiplies a long window's rows by its job count.
  const byJob = groupBy === "by_job";
  const day = aiUsageRawDay;
  const jobId = byJob ? u.jobId : sql`NULL::text`;
  const liveSelect = sql`
    SELECT
      to_char(${day}, 'YYYY-MM-DD') AS "day",
      ${u.feature} AS "feature",
      ${u.provider} AS "provider",
      ${u.model} AS "model",
      ${u.operation} AS "operation",
      ${u.jobKind} AS "jobKind",
      ${jobId} AS "jobId",
      ${u.cacheStatus} AS "cacheStatus",
      ${u.applicationCacheStatus} AS "applicationCacheStatus",
      ${u.transport} AS "transport",
      ${aiUsageRawMetricsSql("live")}
    FROM ${aiUsage} u
    WHERE ${u.createdAt} >= ${since}${liveEnd ? sql` AND ${liveEnd}` : sql``}
    GROUP BY ${day}, ${u.feature}, ${u.provider}, ${u.model},
      ${u.operation}, ${u.jobKind}, ${jobId}, ${u.cacheStatus},
      ${u.applicationCacheStatus}, ${u.transport}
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
              AI_USAGE_BILLING_REASONS.map(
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
            AI_USAGE_BILLING_REASONS.map(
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
        billingReasons: AI_USAGE_BILLING_REASONS.filter(
          (_, index) => reasons[index],
        ),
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

const ladderHealthRow = z.object({
  ladderId: z.string(),
  rungId: z.string(),
  observedCalls: z.coerce.number().int().nonnegative(),
  failedCalls: z.coerce.number().int().nonnegative(),
  p95DurationMs: z.coerce.number().nonnegative().nullable(),
  dailyFailedCalls: z.record(z.string(), z.coerce.number().int().nonnegative()),
});

/**
 * SQL `CASE` matching `attributeUsageToLadderRung` from `AI_LADDERS` so raw
 * `AiUsage` observations partition into the exact same ladder rungs for
 * single-pass `percentile_cont(0.95)` and failure aggregation.
 */
function ladderRungIdSql(
  table: {
    model: AnyColumn;
    provider: AnyColumn;
    transport: AnyColumn;
    costEvidence: AnyColumn;
  } = u,
): SQL {
  const chatLadder = AI_LADDERS.find((ladder) => ladder.id === "chat");
  const allChatModels = supportedChatModelSchema.options;
  const planReason = aiCostEvidenceSchema.shape.billingReason.enum.plan;
  const isPlanSql = sql`(${table.transport} = ${aiUsageTransport.enum.chatgpt} OR ${table.costEvidence}->>'billingReason' = ${planReason})`;

  const clauses: SQL[] = [
    sql`WHEN ${table.model} = ANY(${textArrayParam(allChatModels)}) AND ${isPlanSql} THEN 'chat:plan'`,
  ];

  for (const rung of chatLadder?.rungs ?? []) {
    if (rung.billingChannel !== "credit" || rung.models.length === 0) continue;
    clauses.push(
      sql`WHEN ${table.model} = ANY(${textArrayParam(rung.models)}) THEN ${rung.id}`,
    );
  }

  for (const ladder of AI_LADDERS) {
    if (ladder.id === "chat") continue;
    for (const rung of ladder.rungs) {
      if (rung.models.length === 0) continue;
      clauses.push(
        sql`WHEN ${table.model} = ANY(${textArrayParam(rung.models)}) THEN ${rung.id}`,
      );
    }
  }

  return sql`CASE ${sql.join(clauses, sql` `)} ELSE 'historical:' || ${table.provider} || ':' || ${table.model} END`;
}

/**
 * Exact raw-observation failure counts and p95 latency per attributed ladder
 * rung over retained `AiUsage` rows within `days`. Percentiles are computed
 * across individual observations (`percentile_cont(0.95)`), never averaged.
 */
export async function summarizeAiLadderHealth(
  db: Database,
  days: number,
  now = new Date(),
): Promise<AiLadderRungHealth[]> {
  const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const rungIdExpr = ladderRungIdSql();
  const result = await getDb(db).execute<z.input<typeof ladderHealthRow>>(sql`
    WITH scoped AS (
      SELECT
        ${rungIdExpr} AS "rungId",
        to_char(${aiUsageRawDay}, 'YYYY-MM-DD') AS "day",
        ${u.status} AS "status",
        ${u.durationMs} AS "durationMs"
      FROM ${aiUsage} u
      WHERE ${u.createdAt} >= ${since}
    ),
    daily_failures AS (
      SELECT
        "rungId",
        jsonb_object_agg("day", "failedCount") AS "dailyFailedCalls"
      FROM (
        SELECT "rungId", "day", count(*)::int AS "failedCount"
        FROM scoped
        WHERE "status" = ${aiUsageStatus.enum.failed}
        GROUP BY "rungId", "day"
      ) d
      GROUP BY "rungId"
    )
    SELECT
      split_part(s."rungId", ':', 1) AS "ladderId",
      s."rungId",
      count(*)::int AS "observedCalls",
      count(*) FILTER (WHERE s."status" = ${aiUsageStatus.enum.failed})::int AS "failedCalls",
      round((percentile_cont(0.95) WITHIN GROUP (ORDER BY s."durationMs"))::numeric)::int AS "p95DurationMs",
      coalesce(df."dailyFailedCalls", '{}'::jsonb) AS "dailyFailedCalls"
    FROM scoped s
    LEFT JOIN daily_failures df ON df."rungId" = s."rungId"
    GROUP BY s."rungId", df."dailyFailedCalls"
    ORDER BY s."rungId"
  `);
  return z.array(ladderHealthRow).parse(result.rows);
}

/** Continuous ascending household day buckets (`YYYY-MM-DD`) covering `days` and any earlier data day. */
export function buildHouseholdDayBuckets(
  days: number,
  observedDays: Iterable<string>,
  now = new Date(),
): string[] {
  const endDay = householdLocalDate(now);
  let startDay = shiftPlainDate(endDay, 1 - days);
  for (const day of observedDays) {
    if (day < startDay) startDay = day;
  }
  const buckets: string[] = [];
  for (
    let current = startDay;
    current <= endDay;
    current = shiftPlainDate(current, 1)
  ) {
    buckets.push(current);
  }
  return buckets;
}

/**
 * Frontier-model token totals and run/call counts grouped by `Run.purpose`
 * over retained raw `AiUsage` rows within the window. Used to extrapolate
 * estimated per-run cost across every declared Frontier model.
 */
export async function summarizeRunUsageBenchmarks(
  db: Database,
  days: number,
): Promise<AiRunUsageBenchmarkRow[]> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const runCount = sql<number>`count(distinct ${aiUsage.runId})::int`;
  const rows = await getDb(db)
    .select({
      purpose: run.purpose,
      runs: runCount,
      calls: sql<number>`count(*)::int`,
      inputTokens: sql<number>`coalesce(sum(${aiUsage.inputTokens}), 0)::bigint`,
      outputTokens: sql<number>`coalesce(sum(${aiUsage.outputTokens}), 0)::bigint`,
      cacheReadTokens: sql<number>`coalesce(sum(${aiUsage.cacheReadTokens}), 0)::bigint`,
      cacheWriteTokens: sql<number>`coalesce(sum(${aiUsage.cacheWriteTokens}), 0)::bigint`,
    })
    .from(aiUsage)
    .innerJoin(run, eq(aiUsage.runId, run.id))
    .where(
      and(
        gte(aiUsage.createdAt, since),
        isNull(run.deletedAt),
        inArray(aiUsage.model, [...supportedChatModelSchema.options]),
        not(failedWithoutUsage),
      ),
    )
    .groupBy(run.purpose)
    .orderBy(desc(runCount), asc(run.purpose));

  return rows.flatMap((row) => {
    const parsed = runPurpose.safeParse(row.purpose);
    if (!parsed.success) return [];
    return [
      {
        purpose: parsed.data,
        runs: Number(row.runs),
        calls: Number(row.calls),
        inputTokens: Number(row.inputTokens),
        outputTokens: Number(row.outputTokens),
        cacheReadTokens: Number(row.cacheReadTokens),
        cacheWriteTokens: Number(row.cacheWriteTokens),
      },
    ];
  });
}

const runUsageCursor = jsonCursor(
  z.object({ createdAt: z.iso.datetime(), id: z.uuid() }),
  { invalid: "Invalid AI usage cursor" },
);

/** The charged cost, in micros, of every call one Run recorded; unpriced calls add nothing. */
export async function runChargedMicros(
  db: Database,
  runId: RunId,
): Promise<number> {
  const [row] = await getDb(db)
    .select({
      charged: sql<number>`coalesce(sum(${aiUsage.chargedCost}), 0)`.mapWith(
        Number,
      ),
    })
    .from(aiUsage)
    .where(eq(aiUsage.runId, runId));
  return Math.ceil((row?.charged ?? 0) * 1_000_000);
}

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
  const scopedJobs = sql`scoped_jobs AS (
    SELECT j.id, j.kind FROM "ImageProcessingJob" j
    WHERE j."runId" = ANY(${uuidArrayParam(runIds)}) AND ${notDeleted("j")}
  )`;
  // Correlating job membership under an OR re-scans jobs for every unrelated
  // usage row. Build the ID set through run/job indexes first; UNION preserves
  // one contribution when both lineage paths reach the same call.
  const attributed = sql`${aiUsage.id} IN (
    WITH ${scopedJobs}
    SELECT u.id FROM "AiUsage" u
      WHERE u."runId" = ANY(${uuidArrayParam(runIds)})
    UNION
    SELECT u.id FROM scoped_jobs j JOIN "AiUsage" u
      ON u."jobKind" = j.kind AND u."jobId" = j.id::text
    UNION
    SELECT u.id FROM (
        SELECT DISTINCT e.details->>'id' AS id FROM scoped_jobs j
        JOIN "ImageProcessingEvent" e ON e."jobId" = j.id AND e.event = 'execution.receipt'
      ) attempt
      JOIN "AiUsage" u ON u."jobKind" = 'image_processing_attempt' AND u."jobId" = attempt.id
  )`;
  const externalCoverage = sql`EXISTS (SELECT 1 FROM "Run" r
    WHERE r.id = ANY(${uuidArrayParam(runIds)}) AND ${notDeleted("r")} AND r.input->>${"processor"} = ${photoRunProcessor.enum.external})`;
  // `attempts` is these jobs' receipts, read once: reading every job's history
  // again for each job dominated this whole call.
  const missingImageCoverage = (allowDeviceCharge: boolean) => sql`(
    EXISTS (SELECT 1 FROM scoped_jobs j
      WHERE NOT EXISTS (SELECT 1 FROM attempts a WHERE a."jobId" = j.id)
        AND NOT EXISTS (SELECT 1 FROM "AiUsage" u WHERE u."jobKind" = j.kind AND u."jobId" = j.id::text))
    OR EXISTS (SELECT 1 FROM attempts a JOIN scoped_jobs j ON j.id = a."jobId"
      WHERE NOT coalesce(${allowDeviceCharge} AND a.executor->>${"kind"} = ${"device"} AND a.state IN (${imageProcessingAttemptState.enum.ready}, ${imageProcessingAttemptState.enum.skipped}), false)
        AND NOT EXISTS (SELECT 1 FROM "AiUsage" u WHERE u."jobKind" = 'image_processing_attempt' AND u."jobId" = a.id::text)
        AND NOT EXISTS (SELECT 1 FROM "AiUsage" u WHERE u."jobKind" = j.kind AND u."jobId" = j.id::text AND u.attempt = a.number))
  )`;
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
      charge: aiUsage.chargedCost,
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
    database.select(aiCostSummarySql()).from(aiUsage).where(attributed),
    database
      .select({
        id: aiUsage.id,
        createdAt: aiUsage.createdAt,
        cursorCreatedAt: sql<string>`to_char(${aiUsage.createdAt}, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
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
        standardCost: aiUsage.standardCost,
        costEvidence: aiUsage.costEvidence,
        chargedCost: aiUsage.chargedCost,
      })
      .from(aiUsage)
      .where(
        and(
          attributed,
          cursor
            ? sql`(${aiUsage.createdAt}, ${aiUsage.id}) < (${cursor.createdAt}::timestamp, ${cursor.id}::uuid)`
            : undefined,
        ),
      )
      .orderBy(desc(aiUsage.createdAt), desc(aiUsage.id))
      .limit(limit + 1),
    database.execute<{
      chargedIncomplete: boolean;
      standardIncomplete: boolean;
    }>(
      sql`WITH ${scopedJobs}, attempts AS MATERIALIZED (
        SELECT id, "jobId", number, state, executor
        FROM ${imageExecutionReceiptsForJobs(sql`ARRAY(SELECT id FROM scoped_jobs)`)}
      ) SELECT
      (${externalCoverage} OR ${missingImageCoverage(true)}) AS "chargedIncomplete",
      (${externalCoverage} OR ${missingImageCoverage(false)}) AS "standardIncomplete"`,
      "objects",
    ),
    database
      .select({
        feature: aiUsage.feature,
        provider: aiUsage.provider,
        model: aiUsage.model,
        ...aiChargedCostSql(),
        inputTokens: tokenSum(aiUsage.inputTokens),
        outputTokens: tokenSum(aiUsage.outputTokens),
        cacheReadTokens: tokenSum(aiUsage.cacheReadTokens),
        cacheWriteTokens: tokenSum(aiUsage.cacheWriteTokens),
      })
      .from(aiUsage)
      .where(attributed)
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
  const pageRows = rows.slice(0, limit);
  const last = pageRows.at(-1);
  const records = pageRows.map(
    ({ cursorCreatedAt: _cursorCreatedAt, ...record }) => record,
  );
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
            createdAt: last.cursorCreatedAt,
            id: last.id,
          })
        : null,
  };
}
