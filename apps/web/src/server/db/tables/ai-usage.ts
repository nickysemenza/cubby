import type { RunId } from "@cubby/schemas/identifiers";
import {
  aiUsageTransportValues,
  type AiUsageTransport,
} from "@cubby/schemas/telemetry";
import type { AiCostEvidence } from "@cubby/schemas/values/ai/pricing";
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import { entityRef, entityRefFk, pkUuid } from "~/server/db/schema-primitives";
// oxlint-disable-next-line import/no-cycle -- Drizzle FK thunks between generated entity tables and hand-written tables
import { run } from "~/server/generated/entity-table-definitions.gen";

export const aiUsage = pgTable(
  "AiUsage",
  {
    id: pkUuid(),
    feature: text("feature").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    operation: text("operation").notNull(),
    // Every AI call belongs to a Run, which carries the caller attribution.
    /** The member or agent session that spent this; automatic work has none. */
    runId: uuid("runId")
      .$type<RunId>()
      .references(() => run.id, { name: "AiUsage_runId_Run_id_fk" }),
    jobKind: text("jobKind"),
    jobId: text("jobId"),
    inputTokens: integer("inputTokens"),
    outputTokens: integer("outputTokens"),
    cacheReadTokens: integer("cacheReadTokens"),
    cacheWriteTokens: integer("cacheWriteTokens"),
    attempt: integer("attempt").notNull().default(1),
    status: text("status")
      .notNull()
      .$type<"succeeded" | "failed">()
      .default("succeeded"),
    gatewayLogId: text("gatewayLogId"),
    // A failed call's scrubbed, bounded provider refusal or error.
    failure: text("failure"),
    standardCost: doublePrecision("standardCost"),
    chargedCost: doublePrecision("chargedCost"),
    costEvidence: jsonb("costEvidence").$type<AiCostEvidence>(),
    durationMs: integer("durationMs").notNull(),
    cacheStatus: text("cacheStatus").$type<"hit" | "miss" | "none">(),
    applicationCacheStatus: text("applicationCacheStatus").$type<
      "hit" | "miss" | "none"
    >(),
    // Every current writer names what carried the call. The default covers
    // writers deployed before this column (the migration runs before the new
    // Worker deploys) and rows without evidence; the migration backfilled
    // history from positive evidence only.
    transport: text("transport")
      .notNull()
      .default("unknown")
      .$type<AiUsageTransport>(),
    ...entityRef<string>({ nullable: true }),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("AiUsage_feature_createdAt_idx").on(
      table.feature,
      table.createdAt.desc(),
    ),
    index("AiUsage_model_createdAt_idx").on(
      table.model,
      table.createdAt.desc(),
    ),
    index("AiUsage_entity_idx").on(table.entityKind, table.entityId),
    index("AiUsage_job_idx").on(table.jobKind, table.jobId),
    index("AiUsage_run_idx").on(table.runId),
    // The household AI budget sums each six-hour window by time.
    index("AiUsage_createdAt_idx").on(table.createdAt),
    check(
      "AiUsage_transport_check",
      sql`${table.transport} IN (${sql.raw(aiUsageTransportValues.map((value) => `'${value}'`).join(", "))})`,
    ),
    // Both columns are nullable (a call may have no subject entity); MATCH
    // SIMPLE skips the FK check whenever either is null (ADR 0006).
    entityRefFk("AiUsage_entity_fk", table),
  ],
);

/**
 * Daily rollups of historical AiUsage rows older than the raw retention window.
 * Nullable grouping dimensions use empty strings so the composite primary key
 * supports atomic ON CONFLICT upserts without NULL-distinct duplicates.
 */
export const aiUsageDailyRollup = pgTable(
  "AiUsageDailyRollup",
  {
    day: text("day").notNull(),
    feature: text("feature").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    operation: text("operation").notNull(),
    jobKind: text("jobKind").notNull().default(""),
    cacheStatus: text("cacheStatus").notNull().default(""),
    applicationCacheStatus: text("applicationCacheStatus")
      .notNull()
      .default(""),
    transport: text("transport").notNull().$type<AiUsageTransport>(),
    inputTokens: bigint("inputTokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("outputTokens", { mode: "number" })
      .notNull()
      .default(0),
    cacheReadTokens: bigint("cacheReadTokens", { mode: "number" })
      .notNull()
      .default(0),
    cacheWriteTokens: bigint("cacheWriteTokens", { mode: "number" })
      .notNull()
      .default(0),
    standardCost: doublePrecision("standardCost").notNull().default(0),
    chargedCost: doublePrecision("chargedCost").notNull().default(0),
    standardUnpricedCount: integer("standardUnpricedCount")
      .notNull()
      .default(0),
    chargedUnpricedCount: integer("chargedUnpricedCount").notNull().default(0),
    savings: doublePrecision("savings").notNull().default(0),
    comparedCalls: integer("comparedCalls").notNull().default(0),
    callCount: integer("callCount").notNull().default(0),
    failedWithoutUsageCount: integer("failedWithoutUsageCount")
      .notNull()
      .default(0),
    billingReasons: jsonb("billingReasons")
      .$type<AiCostEvidence["billingReason"][]>()
      .notNull()
      .default([]),
    splitInput: doublePrecision("splitInput").notNull().default(0),
    splitCacheWrite: doublePrecision("splitCacheWrite").notNull().default(0),
    splitCacheRead: doublePrecision("splitCacheRead").notNull().default(0),
    splitOutput: doublePrecision("splitOutput").notNull().default(0),
    unsplitCost: doublePrecision("unsplitCost").notNull().default(0),
    unsplitCount: integer("unsplitCount").notNull().default(0),
    savedPlan: doublePrecision("savedPlan").notNull().default(0),
    savedSubscriberCredit: doublePrecision("savedSubscriberCredit")
      .notNull()
      .default(0),
    savedCache: doublePrecision("savedCache").notNull().default(0),
    savedDiscount: doublePrecision("savedDiscount").notNull().default(0),
    durationMs: bigint("durationMs", { mode: "number" }).notNull().default(0),
  },
  (table) => [
    primaryKey({
      name: "AiUsageDailyRollup_pkey",
      columns: [
        table.day,
        table.feature,
        table.provider,
        table.model,
        table.operation,
        table.jobKind,
        table.cacheStatus,
        table.applicationCacheStatus,
        table.transport,
      ],
    }),
    check(
      "AiUsageDailyRollup_transport_check",
      sql`${table.transport} IN (${sql.raw(aiUsageTransportValues.map((value) => `'${value}'`).join(", "))})`,
    ),
  ],
);
