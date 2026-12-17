import {
  checkInDecisionStatusSchema,
  coachingConfidenceSchema,
  coachingGoalKindSchema,
  coachingHistoryRecordKindSchema,
  coachingHoldReasonSchema,
  coachingModeSchema,
  completenessSourceSchema,
  dayCompletenessKindSchema,
  dayCompletenessReviewSchema,
  intakeEvidenceSourceSchema,
  proteinTargetModeSchema,
  weightEvidenceSourceSchema,
  type CheckInDecisionStatus,
  type CheckInProposalSnapshot,
  type CoachingConfidence,
  type CoachingDayBenchmarksOut,
  type CoachingExpenditureStatus,
  type CoachingGoalKind,
  type CoachingHistoryBatchCounts,
  type CoachingHistoryPayload,
  type CoachingHistoryRecordKind,
  type CoachingHoldReason,
  type CoachingMode,
  type CoachingSourcePrecedence,
  type CoachingUpdateBreakdown,
  type CompletenessSource,
  type DayCalorieDistribution,
  type DayCompletenessKind,
  type DayCompletenessReview,
  type DayReviewReason,
  type IntakeEvidenceSource,
  type ProteinTargetMode,
  type WeeklyMacroTargets,
  type WeightEvidenceSource,
} from "@cubby/schemas/coaching";
import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
import { getTableName, sql } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import type { DiaryDayInput } from "~/lib/coaching-algorithm";
import { user } from "~/server/db/auth.schema";
import {
  baseTimestamps,
  pkUuid,
  softDeletedAt,
} from "~/server/db/schema-primitives";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";
import { ledgerParty } from "~/server/generated/entity-table-definitions.gen";

/**
 * Per-member coaching program, versioned by `effectiveFrom` so changing goals
 * never mutates prior accepted check-ins or historical cutover boundaries.
 */
export const coachingProgram = pgTable(
  "CoachingProgram",
  {
    id: pkUuid(),
    memberId: uuid("memberId").notNull().$type<LedgerPartyId>(),
    effectiveFrom: text("effectiveFrom").notNull(),
    effectiveTo: text("effectiveTo"),
    goalKind: text("goalKind").notNull().$type<CoachingGoalKind>(),
    targetWeightKg: doublePrecision("targetWeightKg"),
    weeklyRatePct: doublePrecision("weeklyRatePct").notNull().default(0),
    initialExpenditureKcal: doublePrecision("initialExpenditureKcal"),
    calorieFloorKcal: integer("calorieFloorKcal").notNull().default(1200),
    proteinTargetMode: text("proteinTargetMode")
      .notNull()
      .default("g_per_kg")
      .$type<ProteinTargetMode>(),
    proteinTargetValue: doublePrecision("proteinTargetValue").notNull(),
    fatSharePct: doublePrecision("fatSharePct").notNull().default(28),
    dayDistribution: jsonb("dayDistribution")
      .notNull()
      .$type<DayCalorieDistribution>(),
    checkInWeekday: integer("checkInWeekday").notNull().default(1),
    coachingMode: text("coachingMode")
      .notNull()
      .default("adaptive")
      .$type<CoachingMode>(),
    cutoverDate: text("cutoverDate"),
    sourcePrecedence: jsonb("sourcePrecedence")
      .notNull()
      .$type<CoachingSourcePrecedence>(),
    activeTargetKcal: integer("activeTargetKcal"),
    activeMacroTargets: jsonb(
      "activeMacroTargets",
    ).$type<WeeklyMacroTargets | null>(),
    notes: text("notes"),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "CoachingProgram",
        "memberId",
        getTableName(ledgerParty),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.memberId],
      foreignColumns: [ledgerParty.id],
    }),
    uniqueIndex("CoachingProgram_live_member_effectiveFrom_key")
      .on(table.memberId, table.effectiveFrom)
      .where(sql`${table.deletedAt} IS NULL`),
    index("CoachingProgram_member_effectiveFrom_idx")
      .on(table.memberId, table.effectiveFrom.desc())
      .where(sql`${table.deletedAt} IS NULL`),
    check(
      "CoachingProgram_goalKind_check",
      sql`${table.goalKind} IN (${sqlEnumList(coachingGoalKindSchema)})`,
    ),
    check(
      "CoachingProgram_proteinTargetMode_check",
      sql`${table.proteinTargetMode} IN (${sqlEnumList(proteinTargetModeSchema)})`,
    ),
    check(
      "CoachingProgram_coachingMode_check",
      sql`${table.coachingMode} IN (${sqlEnumList(coachingModeSchema)})`,
    ),
    check(
      "CoachingProgram_calorieFloor_check",
      sql`${table.calorieFloorKcal} >= 1200 AND ${table.calorieFloorKcal} <= 4000`,
    ),
    check(
      "CoachingProgram_checkInWeekday_check",
      sql`${table.checkInWeekday} >= 0 AND ${table.checkInWeekday} <= 6`,
    ),
    check(
      "CoachingProgram_rate_check",
      sql`(${table.goalKind} = ${sqlEnumConstant(coachingGoalKindSchema, "maintain")} AND ${table.weeklyRatePct} = 0)
        OR (${table.goalKind} = ${sqlEnumConstant(coachingGoalKindSchema, "lose")} AND ${table.weeklyRatePct} > 0 AND ${table.weeklyRatePct} <= 1.5)
        OR (${table.goalKind} = ${sqlEnumConstant(coachingGoalKindSchema, "gain")} AND ${table.weeklyRatePct} > 0 AND ${table.weeklyRatePct} <= 1.0)`,
    ),
    check(
      "CoachingProgram_effectiveRange_check",
      sql`${table.effectiveTo} IS NULL OR ${table.effectiveTo} >= ${table.effectiveFrom}`,
    ),
  ],
);

export type CoachingProgramRow = typeof coachingProgram.$inferSelect;

/**
 * Per-member day completeness overrides (complete, partial, intentional fasting,
 * or untracked). Only uncertain days are surfaced for weekly review.
 */
export const coachingDayReview = pgTable(
  "CoachingDayReview",
  {
    id: pkUuid(),
    memberId: uuid("memberId").notNull().$type<LedgerPartyId>(),
    date: text("date").notNull(),
    completeness: text("completeness").notNull().$type<DayCompletenessReview>(),
    note: text("note"),
    reviewedByUserId: text("reviewedByUserId")
      .notNull()
      .$type<UserId>()
      .references(() => user.id, {
        name: "CoachingDayReview_reviewedByUserId_user_id_fk",
      }),
    reviewedAt: timestamp("reviewedAt", { mode: "date" })
      .notNull()
      .defaultNow(),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "CoachingDayReview",
        "memberId",
        getTableName(ledgerParty),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.memberId],
      foreignColumns: [ledgerParty.id],
    }),
    uniqueIndex("CoachingDayReview_live_member_date_key")
      .on(table.memberId, table.date)
      .where(sql`${table.deletedAt} IS NULL`),
    index("CoachingDayReview_member_date_idx")
      .on(table.memberId, table.date.desc())
      .where(sql`${table.deletedAt} IS NULL`),
    check(
      "CoachingDayReview_completeness_check",
      sql`${table.completeness} IN (${sqlEnumList(dayCompletenessReviewSchema)})`,
    ),
  ],
);

export type CoachingDayReviewRow = typeof coachingDayReview.$inferSelect;

/**
 * Weekly coaching check-in decisions.
 * Preserves the exact algorithm version, proposal snapshot, and member decision
 * (accept / edit / skip / held) so later history corrections never silently
 * alter accepted calorie/macro targets.
 */
export const coachingCheckIn = pgTable(
  "CoachingCheckIn",
  {
    id: pkUuid(),
    memberId: uuid("memberId").notNull().$type<LedgerPartyId>(),
    programId: uuid("programId").references(() => coachingProgram.id, {
      name: "CoachingCheckIn_programId_CoachingProgram_id_fk",
      onDelete: "set null",
    }),
    checkInDate: text("checkInDate").notNull(),
    windowFrom: text("windowFrom").notNull(),
    windowTo: text("windowTo").notNull(),
    algorithmVersion: text("algorithmVersion").notNull(),
    status: text("status").notNull().$type<CheckInDecisionStatus>(),
    proposal: jsonb("proposal").notNull().$type<CheckInProposalSnapshot>(),
    acceptedTargetKcal: integer("acceptedTargetKcal"),
    acceptedMacroTargets: jsonb(
      "acceptedMacroTargets",
    ).$type<WeeklyMacroTargets | null>(),
    editedReason: text("editedReason"),
    decidedByUserId: text("decidedByUserId")
      .$type<UserId>()
      .references(() => user.id, {
        name: "CoachingCheckIn_decidedByUserId_user_id_fk",
      }),
    decidedAt: timestamp("decidedAt", { mode: "date" }),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "CoachingCheckIn",
        "memberId",
        getTableName(ledgerParty),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.memberId],
      foreignColumns: [ledgerParty.id],
    }),
    uniqueIndex("CoachingCheckIn_live_member_checkInDate_key")
      .on(table.memberId, table.checkInDate)
      .where(sql`${table.deletedAt} IS NULL`),
    index("CoachingCheckIn_member_checkInDate_idx")
      .on(table.memberId, table.checkInDate.desc())
      .where(sql`${table.deletedAt} IS NULL`),
    check(
      "CoachingCheckIn_status_check",
      sql`${table.status} IN (${sqlEnumList(checkInDecisionStatusSchema)})`,
    ),
    check(
      "CoachingCheckIn_window_check",
      sql`${table.windowFrom} <= ${table.windowTo}`,
    ),
  ],
);

export type CoachingCheckInRow = typeof coachingCheckIn.$inferSelect;

export interface CoachingDailyStatePayload {
  needsReview: boolean;
  reviewReason: DayReviewReason | null;
  eatenFoodCount: number;
  plannedFoodCount: number;
  skippedFoodCount: number;
  expenditureStatus: CoachingExpenditureStatus;
  lastExpenditureUpdateDate: string | null;
  updateBreakdown: CoachingUpdateBreakdown | null;
  wasInnovationClipped: boolean;
  benchmarks: CoachingDayBenchmarksOut | null;
}

/**
 * Rebuildable causal daily state (trend weight, adaptive expenditure,
 * uncertainty, hold reason, and chosen evidence sources).
 * Strictly causal: row for `date` depends only on inputs on or before `date`.
 */
export const coachingDailyState = pgTable(
  "CoachingDailyState",
  {
    id: pkUuid(),
    memberId: uuid("memberId").notNull().$type<LedgerPartyId>(),
    date: text("date").notNull(),
    algorithmVersion: text("algorithmVersion").notNull(),
    revision: text("revision"),
    scaleWeightKg: doublePrecision("scaleWeightKg"),
    weightSource: text("weightSource").$type<WeightEvidenceSource | null>(),
    trendWeightKg: doublePrecision("trendWeightKg"),
    weightVelocityKgPerWeek: doublePrecision("weightVelocityKgPerWeek"),
    intakeKcal: doublePrecision("intakeKcal"),
    intakeProteinG: doublePrecision("intakeProteinG"),
    intakeCarbsG: doublePrecision("intakeCarbsG"),
    intakeFatG: doublePrecision("intakeFatG"),
    intakeFiberG: doublePrecision("intakeFiberG"),
    intakeSource: text("intakeSource").$type<IntakeEvidenceSource | null>(),
    dayCompleteness: text("dayCompleteness")
      .notNull()
      .$type<DayCompletenessKind>(),
    completenessSource: text("completenessSource")
      .notNull()
      .$type<CompletenessSource>(),
    hasEstimates: boolean("hasEstimates").notNull().default(false),
    expenditureKcal: doublePrecision("expenditureKcal"),
    expenditureUncertaintyKcal: doublePrecision("expenditureUncertaintyKcal"),
    isHeld: boolean("isHeld").notNull().default(false),
    holdReason: text("holdReason").$type<CoachingHoldReason | null>(),
    confidence: text("confidence").notNull().$type<CoachingConfidence>(),
    inputFingerprint: text("inputFingerprint").notNull(),
    /** Rich display/review fields persisted so overview reads need no live replay. */
    payload: jsonb("payload").$type<CoachingDailyStatePayload | null>(),
    computedAt: timestamp("computedAt", { mode: "date" })
      .notNull()
      .defaultNow(),
    ...baseTimestamps(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "CoachingDailyState",
        "memberId",
        getTableName(ledgerParty),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.memberId],
      foreignColumns: [ledgerParty.id],
    }),
    uniqueIndex("CoachingDailyState_member_date_key").on(
      table.memberId,
      table.date,
    ),
    index("CoachingDailyState_member_date_desc_idx").on(
      table.memberId,
      table.date.desc(),
    ),
    check(
      "CoachingDailyState_weightSource_check",
      sql`${table.weightSource} IS NULL OR ${table.weightSource} IN (${sqlEnumList(weightEvidenceSourceSchema)})`,
    ),
    check(
      "CoachingDailyState_intakeSource_check",
      sql`${table.intakeSource} IS NULL OR ${table.intakeSource} IN (${sqlEnumList(intakeEvidenceSourceSchema)})`,
    ),
    check(
      "CoachingDailyState_dayCompleteness_check",
      sql`${table.dayCompleteness} IN (${sqlEnumList(dayCompletenessKindSchema)})`,
    ),
    check(
      "CoachingDailyState_completenessSource_check",
      sql`${table.completenessSource} IN (${sqlEnumList(completenessSourceSchema)})`,
    ),
    check(
      "CoachingDailyState_holdReason_check",
      sql`${table.holdReason} IS NULL OR ${table.holdReason} IN (${sqlEnumList(coachingHoldReasonSchema)})`,
    ),
    check(
      "CoachingDailyState_confidence_check",
      sql`${table.confidence} IN (${sqlEnumList(coachingConfidenceSchema)})`,
    ),
  ],
);

export type CoachingDailyStateRow = typeof coachingDailyState.$inferSelect;

/**
 * Historical nutrition, body measurements, target snapshots, and imported
 * trend/expenditure benchmarks written through gated MCP batch operations.
 *
 * Non-partial unique identity `(memberId, recordKind, source, externalKey)`
 * retains tombstones (`deletedAt IS NOT NULL`) across stale resends so
 * explicit deletions are never silently resurrected.
 */
export const coachingHistoryRecord = pgTable(
  "CoachingHistoryRecord",
  {
    id: pkUuid(),
    memberId: uuid("memberId").notNull().$type<LedgerPartyId>(),
    recordKind: text("recordKind").notNull().$type<CoachingHistoryRecordKind>(),
    date: text("date").notNull(),
    source: text("source").notNull(),
    externalKey: text("externalKey").notNull(),
    sourcePrecedenceRank: integer("sourcePrecedenceRank")
      .notNull()
      .default(100),
    payload: jsonb("payload").notNull().$type<CoachingHistoryPayload>(),
    payloadHash: text("payloadHash").notNull(),
    provenanceNote: text("provenanceNote"),
    batchKey: text("batchKey"),
    revision: integer("revision").notNull().default(1),
    tombstoneReason: text("tombstoneReason"),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "CoachingHistoryRecord",
        "memberId",
        getTableName(ledgerParty),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.memberId],
      foreignColumns: [ledgerParty.id],
    }),
    uniqueIndex("CoachingHistoryRecord_identity_key").on(
      table.memberId,
      table.recordKind,
      table.source,
      table.externalKey,
    ),
    index("CoachingHistoryRecord_live_member_kind_date_idx")
      .on(table.memberId, table.recordKind, table.date)
      .where(sql`${table.deletedAt} IS NULL`),
    index("CoachingHistoryRecord_live_member_date_idx")
      .on(table.memberId, table.date)
      .where(sql`${table.deletedAt} IS NULL`),
    check(
      "CoachingHistoryRecord_recordKind_check",
      sql`${table.recordKind} IN (${sqlEnumList(coachingHistoryRecordKindSchema)})`,
    ),
    check("CoachingHistoryRecord_revision_check", sql`${table.revision} > 0`),
    check(
      "CoachingHistoryRecord_precedence_check",
      sql`${table.sourcePrecedenceRank} >= 1 AND ${table.sourcePrecedenceRank} <= 1000`,
    ),
    check(
      "CoachingHistoryRecord_source_check",
      sql`${table.source} ~ '^[a-z0-9]+([_-][a-z0-9]+)*$'`,
    ),
  ],
);

export type CoachingHistoryRecordRow =
  typeof coachingHistoryRecord.$inferSelect;

/**
 * Idempotency ledger for historical nutrition MCP batch upserts and deletes.
 * Stores opaque counts and request hash only — never raw health values.
 */
export const coachingHistoryBatch = pgTable(
  "CoachingHistoryBatch",
  {
    id: pkUuid(),
    memberId: uuid("memberId").notNull().$type<LedgerPartyId>(),
    batchKey: text("batchKey").notNull(),
    source: text("source").notNull(),
    requestHash: text("requestHash").notNull(),
    affectedFrom: text("affectedFrom"),
    affectedTo: text("affectedTo"),
    counts: jsonb("counts").notNull().$type<CoachingHistoryBatchCounts>(),
    recomputedDays: integer("recomputedDays").notNull().default(0),
    actorUserId: text("actorUserId")
      .notNull()
      .$type<UserId>()
      .references(() => user.id, {
        name: "CoachingHistoryBatch_actorUserId_user_id_fk",
      }),
    oauthClientId: text("oauthClientId"),
    ...baseTimestamps(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "CoachingHistoryBatch",
        "memberId",
        getTableName(ledgerParty),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.memberId],
      foreignColumns: [ledgerParty.id],
    }),
    uniqueIndex("CoachingHistoryBatch_member_batchKey_key").on(
      table.memberId,
      table.batchKey,
    ),
  ],
);

export type CoachingHistoryBatchRow = typeof coachingHistoryBatch.$inferSelect;

/**
 * Rebuildable per-member Diary intake summary for one household day, keyed by
 * a cheap evidence stamp over the day's food rows and the catalog rows they
 * read. Coaching replays reuse a row while its stamp matches and only hydrate
 * changed days. Safe to delete at any time; the next read rebuilds it.
 */
export const coachingDiaryDay = pgTable(
  "CoachingDiaryDay",
  {
    id: pkUuid(),
    memberId: uuid("memberId").notNull().$type<LedgerPartyId>(),
    date: text("date").notNull(),
    stamp: text("stamp").notNull(),
    /** `null` records that the member had no eaten, planned or skipped food. */
    payload: jsonb("payload").$type<DiaryDayInput | null>(),
    /** Next planned→assumed-eaten transition; the row is stale after it. */
    settlesAt: timestamp("settlesAt", { mode: "date" }),
    expiresAt: timestamp("expiresAt", { mode: "date" }).notNull(),
    ...baseTimestamps(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "CoachingDiaryDay",
        "memberId",
        getTableName(ledgerParty),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.memberId],
      foreignColumns: [ledgerParty.id],
    }),
    uniqueIndex("CoachingDiaryDay_member_date_key").on(
      table.memberId,
      table.date,
    ),
  ],
);

export type CoachingDiaryDayRow = typeof coachingDiaryDay.$inferSelect;

/**
 * Per-member coaching replay watermark and dirty-day tracker so `derived.drain`
 * replays only from `earliestDirtyDate` forward (using the prior day's filter
 * checkpoint) and `coaching.getOverview` reads persisted `CoachingDailyState`
 * directly without recomputing on the request path.
 */
export const coachingReplayState = pgTable(
  "CoachingReplayState",
  {
    memberId: uuid("memberId").primaryKey().$type<LedgerPartyId>(),
    algorithmVersion: text("algorithmVersion").notNull(),
    lastComputedRevision: text("lastComputedRevision"),
    computedThroughDate: text("computedThroughDate"),
    earliestDirtyDate: text("earliestDirtyDate"),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "CoachingReplayState",
        "memberId",
        getTableName(ledgerParty),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.memberId],
      foreignColumns: [ledgerParty.id],
    }).onDelete("cascade"),
  ],
);

export type CoachingReplayStateRow = typeof coachingReplayState.$inferSelect;
