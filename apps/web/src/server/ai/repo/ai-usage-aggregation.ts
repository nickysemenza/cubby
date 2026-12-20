import { aiUsageStatus } from "@cubby/schemas/ai";
import {
  type AiCostEvidence,
  aiCostEvidenceSchema,
} from "@cubby/schemas/values/ai/pricing";
import { type AnyColumn, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { householdDaySql } from "~/server/db/helpers/query";
import { aiUsage } from "~/server/db/schema";

export const AI_USAGE_BILLING_REASONS =
  aiCostEvidenceSchema.shape.billingReason.options;

/** Live and retained raw rows use the same columns and SQL alias. */
export const aiUsageRaw = alias(aiUsage, "u");
const u = aiUsageRaw;
export const aiUsageRawDay = householdDaySql(u.createdAt);

/**
 * A failed call that reported no tokens had nothing to price: it is counted
 * separately rather than as an unpriced call.
 */
export function failedWithoutUsageSql(columns: {
  status: AnyColumn | SQL;
  inputTokens: AnyColumn | SQL;
  outputTokens: AnyColumn | SQL;
  cacheReadTokens: AnyColumn | SQL;
  cacheWriteTokens: AnyColumn | SQL;
}): SQL {
  return sql`(${columns.status} = ${aiUsageStatus.enum.failed} AND ${columns.inputTokens} IS NULL AND ${columns.outputTokens} IS NULL AND ${columns.cacheReadTokens} IS NULL AND ${columns.cacheWriteTokens} IS NULL)`;
}

const rawFailedWithoutUsage = failedWithoutUsageSql(u);
const rawRates = sql`${u.costEvidence}#>'{standard,pricingSnapshot,rates}'`;
const rawAvoided = sql`${u.costEvidence}->'avoidedUsage'`;
const rawReason = sql`${u.costEvidence}->>'billingReason'`;

/** One token class's standard cost from each row's own rate snapshot. */
function rawSplitClass(
  column:
    | "inputTokens"
    | "cacheWriteTokens"
    | "cacheReadTokens"
    | "outputTokens",
  rate: "input" | "cache_write" | "cache_read" | "output",
): SQL {
  return sql`coalesce(sum(coalesce(CASE WHEN ${rawAvoided} IS NOT NULL THEN (${rawAvoided}->>${column})::numeric ELSE ${u[column]} END, 0) * coalesce((${rawRates}->>${rate})::numeric, 0) / 1000000) FILTER (WHERE ${rawRates} IS NOT NULL), 0)::float8`;
}

const rawSavedFor = (reason: AiCostEvidence["billingReason"]): SQL =>
  sql`coalesce(sum(${u.standardCost} - ${u.chargedCost}) FILTER (WHERE ${u.standardCost} IS NOT NULL AND ${u.chargedCost} IS NOT NULL AND ${rawReason} = ${reason}), 0)::float8`;

/**
 * Shared raw metric projection over `AiUsage` rows aliased as `u`.
 * Rate and avoided JSON is read inside each aggregate rather than carried
 * through a CTE, keeping hash groups to scalars.
 */
export function aiUsageRawMetricsSql(mode: "live" | "rollup"): SQL {
  const billingReasonsSql =
    mode === "live"
      ? sql`ARRAY[${sql.join(
          AI_USAGE_BILLING_REASONS.map(
            (reason) => sql`bool_or(${rawReason} = ${reason})`,
          ),
          sql`, `,
        )}] AS "reasons"`
      : sql`coalesce(jsonb_agg(DISTINCT ${rawReason} ORDER BY ${rawReason}) FILTER (WHERE ${rawReason} IS NOT NULL), '[]'::jsonb) AS "billingReasons"`;

  return sql`
    coalesce(sum(${u.inputTokens}), 0)::bigint AS "inputTokens",
    coalesce(sum(${u.outputTokens}), 0)::bigint AS "outputTokens",
    coalesce(sum(${u.cacheReadTokens}), 0)::bigint AS "cacheReadTokens",
    coalesce(sum(${u.cacheWriteTokens}), 0)::bigint AS "cacheWriteTokens",
    coalesce(sum(${u.standardCost}), 0)::float8 AS "standardCost",
    coalesce(sum(${u.chargedCost}), 0)::float8 AS "chargedCost",
    count(*) FILTER (WHERE ${u.standardCost} IS NULL AND NOT ${rawFailedWithoutUsage}) AS "standardUnpricedCount",
    count(*) FILTER (WHERE ${u.chargedCost} IS NULL AND NOT ${rawFailedWithoutUsage}) AS "chargedUnpricedCount",
    coalesce(sum(${u.standardCost} - ${u.chargedCost}) FILTER (WHERE ${u.standardCost} IS NOT NULL AND ${u.chargedCost} IS NOT NULL), 0)::float8 AS "savings",
    count(*) FILTER (WHERE ${u.standardCost} IS NOT NULL AND ${u.chargedCost} IS NOT NULL) AS "comparedCalls",
    count(*) AS ${sql.identifier(mode === "live" ? "count" : "callCount")},
    count(*) FILTER (WHERE ${rawFailedWithoutUsage}) AS "failedWithoutUsageCount",
    ${billingReasonsSql},
    ${rawSplitClass("inputTokens", "input")} AS "splitInput",
    ${rawSplitClass("cacheWriteTokens", "cache_write")} AS "splitCacheWrite",
    ${rawSplitClass("cacheReadTokens", "cache_read")} AS "splitCacheRead",
    ${rawSplitClass("outputTokens", "output")} AS "splitOutput",
    coalesce(sum(${u.standardCost}) FILTER (WHERE ${rawRates} IS NULL), 0)::float8 AS "unsplitCost",
    count(*) FILTER (WHERE ${rawRates} IS NULL AND NOT ${rawFailedWithoutUsage}) AS "unsplitCount",
    ${rawSavedFor("plan")} AS "savedPlan",
    ${rawSavedFor("subscriber_credit")} AS "savedSubscriberCredit",
    ${rawSavedFor("cache")} AS "savedCache",
    ${rawSavedFor("discount")} AS "savedDiscount",
    coalesce(sum(${u.durationMs}), 0)::bigint AS "durationMs"
  `;
}
