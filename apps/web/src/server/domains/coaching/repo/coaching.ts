import type {
  CheckInDecisionStatus,
  CheckInProposalSnapshot,
  CoachingGoalKind,
  CoachingHistoryBatchCounts,
  CoachingHistoryPayload,
  CoachingHistoryRecordKind,
  CoachingHistorySummaryOut,
  CoachingMode,
  CoachingSourcePrecedence,
  DayCalorieDistribution,
  DayCompletenessReview,
  ProteinTargetMode,
  WeeklyMacroTargets,
} from "@cubby/schemas/coaching";
import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type LedgerPartyShortcode,
  type UserId,
} from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import { and, asc, desc, eq, gte, inArray, lte, or, sql } from "drizzle-orm";

import type { ComputedDayState, DiaryDayInput } from "~/lib/coaching-algorithm";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  repositoryTransaction,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import {
  coachingCheckIn,
  coachingDailyState,
  coachingDayReview,
  coachingDiaryDay,
  coachingHistoryBatch,
  coachingHistoryRecord,
  coachingProgram,
  type CoachingCheckInRow,
  type CoachingDailyStateRow,
  type CoachingDayReviewRow,
  type CoachingDiaryDayRow,
  type CoachingHistoryBatchRow,
  type CoachingHistoryRecordRow,
  type CoachingProgramRow,
} from "~/server/db/tables/coaching";

export type {
  CoachingCheckInRow,
  CoachingDailyStateRow,
  CoachingDayReviewRow,
  CoachingDiaryDayRow,
  CoachingHistoryBatchRow,
  CoachingHistoryRecordRow,
  CoachingProgramRow,
};
import { currentMemberLedgerParty } from "~/server/domains/ledger-party/repo/current-member-party";
import { createAppError } from "~/server/errors/app-error";
import { ledgerParty } from "~/server/generated/entity-table-definitions.gen";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

export interface ResolvedCoachingMember {
  id: LedgerPartyId;
  shortcode: LedgerPartyShortcode;
  name: string;
  isOwner: boolean;
}

interface UpsertCoachingProgramRecord {
  memberId: LedgerPartyId;
  effectiveFrom: string;
  goalKind: CoachingGoalKind;
  targetWeightKg: number | null;
  weeklyRatePct: number;
  initialExpenditureKcal: number | null;
  calorieFloorKcal: number;
  proteinTargetMode: ProteinTargetMode;
  proteinTargetValue: number;
  fatSharePct: number;
  dayDistribution: DayCalorieDistribution;
  checkInWeekday: number;
  coachingMode: CoachingMode;
  cutoverDate: string | null;
  sourcePrecedence: CoachingSourcePrecedence;
  activeTargetKcal: number | null;
  activeMacroTargets: WeeklyMacroTargets | null;
  notes: string | null;
}

interface UpsertCoachingCheckInRecord {
  memberId: LedgerPartyId;
  programId: string | null;
  checkInDate: string;
  windowFrom: string;
  windowTo: string;
  algorithmVersion: string;
  status: CheckInDecisionStatus;
  proposal: CheckInProposalSnapshot;
  acceptedTargetKcal: number | null;
  acceptedMacroTargets: WeeklyMacroTargets | null;
  editedReason: string | null;
  decidedByUserId: UserId | null;
  decidedAt: Date | null;
}

export interface HistoryRecordIdentity {
  recordKind: CoachingHistoryRecordKind;
  externalKey: string;
}

export interface UpsertHistoryRowInput {
  memberId: LedgerPartyId;
  recordKind: CoachingHistoryRecordKind;
  date: string;
  source: string;
  externalKey: string;
  sourcePrecedenceRank: number;
  payload: CoachingHistoryPayload;
  payloadHash: string;
  provenanceNote: string | null;
  batchKey: string;
  revision: number;
  restore: boolean;
}

interface HistoryBatchInsertInput {
  memberId: LedgerPartyId;
  batchKey: string;
  source: string;
  requestHash: string;
  affectedFrom: string | null;
  affectedTo: string | null;
  counts: CoachingHistoryBatchCounts;
  recomputedDays: number;
  actorUserId: UserId;
  oauthClientId: string | null;
}

interface ReadHistoryQuery {
  memberId: LedgerPartyId;
  recordKinds?: readonly CoachingHistoryRecordKind[];
  source?: string;
  from?: string;
  to?: string;
  includeDeleted: boolean;
  limit: number;
  cursor?: {
    date: string;
    recordKind: CoachingHistoryRecordKind;
    source: string;
    externalKey: string;
  } | null;
}

export interface DiaryDayCacheWrite {
  date: string;
  stamp: string;
  payload: DiaryDayInput | null;
  settlesAt: Date | null;
  expiresAt: Date;
}

export interface CoachingRepository {
  resolveMember(
    actor: ActorContext,
    memberShortcode?: LedgerPartyShortcode,
  ): Promise<ResolvedCoachingMember>;

  listPrograms(memberId: LedgerPartyId): Promise<CoachingProgramRow[]>;
  upsertProgram(
    input: UpsertCoachingProgramRecord,
    previousProgramCloseDate: string | null,
  ): Promise<CoachingProgramRow>;
  listDayReviews(
    memberId: LedgerPartyId,
    from?: string,
    to?: string,
  ): Promise<CoachingDayReviewRow[]>;
  upsertDayReview(input: {
    memberId: LedgerPartyId;
    date: string;
    completeness: DayCompletenessReview;
    note: string | null;
    reviewedByUserId: UserId;
    reviewedAt: Date;
  }): Promise<CoachingDayReviewRow>;
  clearDayReview(memberId: LedgerPartyId, date: string): Promise<boolean>;

  listCheckIns(
    memberId: LedgerPartyId,
    limit?: number,
  ): Promise<CoachingCheckInRow[]>;
  getCheckInByDate(
    memberId: LedgerPartyId,
    checkInDate: string,
  ): Promise<CoachingCheckInRow | null>;
  upsertCheckIn(
    input: UpsertCoachingCheckInRecord,
  ): Promise<CoachingCheckInRow>;

  listDailyStates(
    memberId: LedgerPartyId,
    from: string,
    to: string,
  ): Promise<CoachingDailyStateRow[]>;
  getReplayRevision(memberId: LedgerPartyId): Promise<string | null>;
  upsertDailyStates(
    memberId: LedgerPartyId,
    states: readonly ComputedDayState[],
    revision: string | null,
  ): Promise<void>;

  listDiaryDayCache(
    memberId: LedgerPartyId,
    from: string,
    to: string,
  ): Promise<CoachingDiaryDayRow[]>;
  upsertDiaryDayCache(
    memberId: LedgerPartyId,
    rows: readonly DiaryDayCacheWrite[],
    revision: string | null,
  ): Promise<void>;
  deleteDiaryDayCache(
    memberId: LedgerPartyId,
    dates: readonly string[],
    revision: string,
  ): Promise<void>;

  getHistoryBatch(
    memberId: LedgerPartyId,
    batchKey: string,
  ): Promise<CoachingHistoryBatchRow | null>;
  findHistoryByIdentities(
    memberId: LedgerPartyId,
    source: string,
    identities: readonly HistoryRecordIdentity[],
  ): Promise<CoachingHistoryRecordRow[]>;
  listLiveHistoryForRange(
    memberId: LedgerPartyId,
    from?: string,
    to?: string,
  ): Promise<CoachingHistoryRecordRow[]>;
  listLiveHistoryForDeleteRange(
    memberId: LedgerPartyId,
    source: string,
    recordKinds: readonly CoachingHistoryRecordKind[],
    from: string,
    to: string,
  ): Promise<CoachingHistoryRecordRow[]>;
  readHistoryPage(
    query: ReadHistoryQuery,
  ): Promise<{ rows: CoachingHistoryRecordRow[]; hasMore: boolean }>;
  getHistorySummary(
    memberId: LedgerPartyId,
  ): Promise<CoachingHistorySummaryOut>;
  commitHistoryUpsertBatch(params: {
    upserts: readonly UpsertHistoryRowInput[];
    batch: HistoryBatchInsertInput;
  }): Promise<void>;
  commitHistoryDeleteBatch(params: {
    memberId: LedgerPartyId;
    source: string;
    identities: readonly HistoryRecordIdentity[];
    reason: string;
    batchKey: string;
    deletedAt: Date;
    batch: HistoryBatchInsertInput;
  }): Promise<void>;
  updateHistoryBatchRecomputedDays(
    memberId: LedgerPartyId,
    batchKey: string,
    recomputedDays: number,
  ): Promise<void>;
}

/** Resolve a target household member party and whether the caller owns it. */
async function resolveCoachingMember(
  db: RepositoryQueryInput,
  actor: ActorContext,
  memberShortcode?: LedgerPartyShortcode,
): Promise<ResolvedCoachingMember> {
  const current = await currentMemberLedgerParty(db, actor);
  if (!memberShortcode) {
    if (!current) {
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Sign in as a linked household member or specify a memberId.",
      );
    }
    return {
      id: current.id,
      shortcode: current.shortcode,
      name: current.name,
      isOwner: true,
    };
  }

  const targetId = await resolveLiveShortcode(
    db,
    memberShortcode,
    "ledgerParty",
  );
  if (!targetId) {
    throw createAppError(
      "LEDGER_PARTY_NOT_FOUND",
      `Member not found: ${memberShortcode}`,
    );
  }

  const rows = await repositoryQueries(db)
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
      kind: ledgerParty.kind,
    })
    .from(ledgerParty)
    .where(and(eq(ledgerParty.id, targetId), notDeleted(ledgerParty)))
    .limit(1);
  const row = rows[0];
  if (!row || row.kind !== ledgerPartyKind.enum.member) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Coaching profiles belong only to household members (${memberShortcode}).`,
    );
  }

  const resolvedId = parseEntityId("ledgerParty", row.id);
  return {
    id: resolvedId,
    shortcode: parseShortcodeFor("ledgerParty", row.shortcode),
    name: row.name,
    isOwner: current?.id === resolvedId,
  };
}

// Health erasure changes the member tuple under its owner-write row lock.
async function memberReplayRevision(
  db: RepositoryQueryInput,
  memberId: LedgerPartyId,
  lock = false,
): Promise<string | null> {
  const result = await repositoryQueries(db).execute<{ revision: string }>(sql`
    SELECT concat_ws(':', lp.xmin, lp.ctid) AS revision
    FROM "LedgerParty" lp
    WHERE lp.id = ${memberId} AND ${notDeleted("lp")}
    ${lock ? sql`FOR UPDATE` : sql``}
  `);
  return result.rows[0]?.revision ?? null;
}

export function createPostgresCoachingRepository(
  db: Database,
): CoachingRepository {
  return {
    resolveMember: (actor, memberShortcode) =>
      resolveCoachingMember(db, actor, memberShortcode),

    async listPrograms(memberId) {
      return repositoryQueries(db)
        .select()
        .from(coachingProgram)
        .where(
          and(
            eq(coachingProgram.memberId, memberId),
            notDeleted(coachingProgram),
          ),
        )
        .orderBy(desc(coachingProgram.effectiveFrom));
    },

    async upsertProgram(input, previousProgramCloseDate) {
      return repositoryTransaction(db, async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${input.memberId}::text, 0))`,
        );
        const existing = await tx
          .select()
          .from(coachingProgram)
          .where(
            and(
              eq(coachingProgram.memberId, input.memberId),
              eq(coachingProgram.effectiveFrom, input.effectiveFrom),
              notDeleted(coachingProgram),
            ),
          )
          .limit(1);

        if (existing[0]) {
          const [updated] = await tx
            .update(coachingProgram)
            .set({
              goalKind: input.goalKind,
              targetWeightKg: input.targetWeightKg,
              weeklyRatePct: input.weeklyRatePct,
              initialExpenditureKcal: input.initialExpenditureKcal,
              calorieFloorKcal: input.calorieFloorKcal,
              proteinTargetMode: input.proteinTargetMode,
              proteinTargetValue: input.proteinTargetValue,
              fatSharePct: input.fatSharePct,
              dayDistribution: input.dayDistribution,
              checkInWeekday: input.checkInWeekday,
              coachingMode: input.coachingMode,
              cutoverDate: input.cutoverDate,
              sourcePrecedence: input.sourcePrecedence,
              activeTargetKcal: input.activeTargetKcal,
              activeMacroTargets: input.activeMacroTargets,
              notes: input.notes,
              updatedAt: new Date(),
            })
            .where(eq(coachingProgram.id, existing[0].id))
            .returning();
          return updated!;
        }

        const [next] = await tx
          .select({
            end: sql<string>`(${coachingProgram.effectiveFrom}::date - 1)::text`,
          })
          .from(coachingProgram)
          .where(
            and(
              eq(coachingProgram.memberId, input.memberId),
              sql`${coachingProgram.effectiveFrom} > ${input.effectiveFrom}`,
              notDeleted(coachingProgram),
            ),
          )
          .orderBy(asc(coachingProgram.effectiveFrom))
          .limit(1);
        if (previousProgramCloseDate != null) {
          await tx
            .update(coachingProgram)
            .set({
              effectiveTo: previousProgramCloseDate,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(coachingProgram.memberId, input.memberId),
                lte(coachingProgram.effectiveFrom, previousProgramCloseDate),
                sql`(${coachingProgram.effectiveTo} IS NULL OR ${coachingProgram.effectiveTo} >= ${input.effectiveFrom})`,
                notDeleted(coachingProgram),
              ),
            );
        }

        const [inserted] = await tx
          .insert(coachingProgram)
          .values({
            memberId: input.memberId,
            effectiveFrom: input.effectiveFrom,
            effectiveTo: next?.end ?? null,
            goalKind: input.goalKind,
            targetWeightKg: input.targetWeightKg,
            weeklyRatePct: input.weeklyRatePct,
            initialExpenditureKcal: input.initialExpenditureKcal,
            calorieFloorKcal: input.calorieFloorKcal,
            proteinTargetMode: input.proteinTargetMode,
            proteinTargetValue: input.proteinTargetValue,
            fatSharePct: input.fatSharePct,
            dayDistribution: input.dayDistribution,
            checkInWeekday: input.checkInWeekday,
            coachingMode: input.coachingMode,
            cutoverDate: input.cutoverDate,
            sourcePrecedence: input.sourcePrecedence,
            activeTargetKcal: input.activeTargetKcal,
            activeMacroTargets: input.activeMacroTargets,
            notes: input.notes,
          })
          .returning();
        return inserted!;
      });
    },

    async listDayReviews(memberId, from, to) {
      const predicates = [
        eq(coachingDayReview.memberId, memberId),
        notDeleted(coachingDayReview),
      ];
      if (from) predicates.push(gte(coachingDayReview.date, from));
      if (to) predicates.push(lte(coachingDayReview.date, to));
      return repositoryQueries(db)
        .select()
        .from(coachingDayReview)
        .where(and(...predicates))
        .orderBy(asc(coachingDayReview.date));
    },

    async upsertDayReview(input) {
      return repositoryTransaction(db, async (tx) => {
        const existing = await tx
          .select()
          .from(coachingDayReview)
          .where(
            and(
              eq(coachingDayReview.memberId, input.memberId),
              eq(coachingDayReview.date, input.date),
              notDeleted(coachingDayReview),
            ),
          )
          .limit(1);

        if (existing[0]) {
          const [updated] = await tx
            .update(coachingDayReview)
            .set({
              completeness: input.completeness,
              note: input.note,
              reviewedByUserId: input.reviewedByUserId,
              reviewedAt: input.reviewedAt,
              updatedAt: new Date(),
            })
            .where(eq(coachingDayReview.id, existing[0].id))
            .returning();
          return updated!;
        }

        const [inserted] = await tx
          .insert(coachingDayReview)
          .values({
            memberId: input.memberId,
            date: input.date,
            completeness: input.completeness,
            note: input.note,
            reviewedByUserId: input.reviewedByUserId,
            reviewedAt: input.reviewedAt,
          })
          .returning();
        return inserted!;
      });
    },

    async clearDayReview(memberId, date) {
      const deleted = await repositoryQueries(db)
        .update(coachingDayReview)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(coachingDayReview.memberId, memberId),
            eq(coachingDayReview.date, date),
            notDeleted(coachingDayReview),
          ),
        )
        .returning({ id: coachingDayReview.id });
      return deleted.length > 0;
    },

    async listCheckIns(memberId, limit) {
      const query = repositoryQueries(db)
        .select()
        .from(coachingCheckIn)
        .where(
          and(
            eq(coachingCheckIn.memberId, memberId),
            notDeleted(coachingCheckIn),
          ),
        )
        .orderBy(desc(coachingCheckIn.checkInDate));
      return limit == null ? query : query.limit(limit);
    },

    async getCheckInByDate(memberId, checkInDate) {
      const rows = await repositoryQueries(db)
        .select()
        .from(coachingCheckIn)
        .where(
          and(
            eq(coachingCheckIn.memberId, memberId),
            eq(coachingCheckIn.checkInDate, checkInDate),
            notDeleted(coachingCheckIn),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    },

    async upsertCheckIn(input) {
      return repositoryTransaction(db, async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${input.memberId}::text, 0))`,
        );
        const existing = await tx
          .select()
          .from(coachingCheckIn)
          .where(
            and(
              eq(coachingCheckIn.memberId, input.memberId),
              eq(coachingCheckIn.checkInDate, input.checkInDate),
              notDeleted(coachingCheckIn),
            ),
          )
          .limit(1);

        if (existing[0] && existing[0].status !== "proposed")
          return existing[0];
        if (existing[0]) {
          const [updated] = await tx
            .update(coachingCheckIn)
            .set({
              programId: input.programId,
              windowFrom: input.windowFrom,
              windowTo: input.windowTo,
              algorithmVersion: input.algorithmVersion,
              status: input.status,
              proposal: input.proposal,
              acceptedTargetKcal: input.acceptedTargetKcal,
              acceptedMacroTargets: input.acceptedMacroTargets,
              editedReason: input.editedReason,
              decidedByUserId: input.decidedByUserId,
              decidedAt: input.decidedAt,
              updatedAt: new Date(),
            })
            .where(eq(coachingCheckIn.id, existing[0].id))
            .returning();
          return updated!;
        }

        const [inserted] = await tx
          .insert(coachingCheckIn)
          .values({
            memberId: input.memberId,
            programId: input.programId,
            checkInDate: input.checkInDate,
            windowFrom: input.windowFrom,
            windowTo: input.windowTo,
            algorithmVersion: input.algorithmVersion,
            status: input.status,
            proposal: input.proposal,
            acceptedTargetKcal: input.acceptedTargetKcal,
            acceptedMacroTargets: input.acceptedMacroTargets,
            editedReason: input.editedReason,
            decidedByUserId: input.decidedByUserId,
            decidedAt: input.decidedAt,
          })
          .returning();
        return inserted!;
      });
    },

    async listDailyStates(memberId, from, to) {
      return repositoryQueries(db)
        .select()
        .from(coachingDailyState)
        .where(
          and(
            eq(coachingDailyState.memberId, memberId),
            gte(coachingDailyState.date, from),
            lte(coachingDailyState.date, to),
          ),
        )
        .orderBy(asc(coachingDailyState.date));
    },

    getReplayRevision: (memberId) => memberReplayRevision(db, memberId),

    async upsertDailyStates(memberId, states, revision) {
      if (states.length === 0 || revision == null) return;
      const now = new Date();
      await repositoryTransaction(db, async (tx) => {
        if ((await memberReplayRevision(tx, memberId, true)) !== revision)
          return;
        // Chunked batch upsert so large history rebuilds stay well under PG parameter limits
        const CHUNK_SIZE = 200;
        for (let i = 0; i < states.length; i += CHUNK_SIZE) {
          const chunk = states.slice(i, i + CHUNK_SIZE);
          await tx
            .insert(coachingDailyState)
            .values(
              chunk.map((s) => ({
                memberId,
                date: s.date,
                algorithmVersion: s.algorithmVersion,
                scaleWeightKg: s.scaleWeightKg,
                weightSource: s.weightSource,
                trendWeightKg: s.trendWeightKg,
                weightVelocityKgPerWeek: s.weightVelocityKgPerWeek,
                intakeKcal: s.intakeKcal,
                intakeProteinG: s.intakeProteinG,
                intakeCarbsG: s.intakeCarbsG,
                intakeFatG: s.intakeFatG,
                intakeFiberG: s.intakeFiberG,
                intakeSource: s.intakeSource,
                dayCompleteness: s.dayCompleteness,
                completenessSource: s.completenessSource,
                hasEstimates: s.hasEstimates,
                expenditureKcal: s.expenditureKcal,
                expenditureUncertaintyKcal: s.expenditureUncertaintyKcal,
                isHeld: s.isHeld,
                holdReason: s.holdReason,
                confidence: s.confidence,
                inputFingerprint: s.inputFingerprint,
                computedAt: now,
              })),
            )
            .onConflictDoUpdate({
              target: [coachingDailyState.memberId, coachingDailyState.date],
              set: {
                algorithmVersion: sql`excluded."algorithmVersion"`,
                scaleWeightKg: sql`excluded."scaleWeightKg"`,
                weightSource: sql`excluded."weightSource"`,
                trendWeightKg: sql`excluded."trendWeightKg"`,
                weightVelocityKgPerWeek: sql`excluded."weightVelocityKgPerWeek"`,
                intakeKcal: sql`excluded."intakeKcal"`,
                intakeProteinG: sql`excluded."intakeProteinG"`,
                intakeCarbsG: sql`excluded."intakeCarbsG"`,
                intakeFatG: sql`excluded."intakeFatG"`,
                intakeFiberG: sql`excluded."intakeFiberG"`,
                intakeSource: sql`excluded."intakeSource"`,
                dayCompleteness: sql`excluded."dayCompleteness"`,
                completenessSource: sql`excluded."completenessSource"`,
                hasEstimates: sql`excluded."hasEstimates"`,
                expenditureKcal: sql`excluded."expenditureKcal"`,
                expenditureUncertaintyKcal: sql`excluded."expenditureUncertaintyKcal"`,
                isHeld: sql`excluded."isHeld"`,
                holdReason: sql`excluded."holdReason"`,
                confidence: sql`excluded."confidence"`,
                inputFingerprint: sql`excluded."inputFingerprint"`,
                computedAt: now,
                updatedAt: now,
              },
            });
        }
      });
    },

    async listDiaryDayCache(memberId, from, to) {
      return repositoryQueries(db)
        .select()
        .from(coachingDiaryDay)
        .where(
          and(
            eq(coachingDiaryDay.memberId, memberId),
            gte(coachingDiaryDay.date, from),
            lte(coachingDiaryDay.date, to),
          ),
        );
    },

    async upsertDiaryDayCache(memberId, rows, revision) {
      if (rows.length === 0 || revision == null) return;
      const now = new Date();
      await repositoryTransaction(db, async (tx) => {
        if ((await memberReplayRevision(tx, memberId, true)) !== revision)
          return;
        const CHUNK_SIZE = 200;
        for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
          await tx
            .insert(coachingDiaryDay)
            .values(
              rows.slice(i, i + CHUNK_SIZE).map((row) => ({
                memberId,
                date: row.date,
                stamp: row.stamp,
                payload: row.payload,
                settlesAt: row.settlesAt,
                expiresAt: row.expiresAt,
              })),
            )
            .onConflictDoUpdate({
              target: [coachingDiaryDay.memberId, coachingDiaryDay.date],
              set: {
                stamp: sql`excluded."stamp"`,
                payload: sql`excluded."payload"`,
                settlesAt: sql`excluded."settlesAt"`,
                expiresAt: sql`excluded."expiresAt"`,
                updatedAt: now,
              },
            });
        }
      });
    },

    async deleteDiaryDayCache(memberId, dates, revision) {
      if (dates.length === 0) return;
      await repositoryTransaction(db, async (tx) => {
        if ((await memberReplayRevision(tx, memberId, true)) !== revision)
          return;
        await tx
          .delete(coachingDiaryDay)
          .where(
            and(
              eq(coachingDiaryDay.memberId, memberId),
              inArray(coachingDiaryDay.date, [...dates]),
            ),
          );
      });
    },

    async getHistoryBatch(memberId, batchKey) {
      const rows = await repositoryQueries(db)
        .select()
        .from(coachingHistoryBatch)
        .where(
          and(
            eq(coachingHistoryBatch.memberId, memberId),
            eq(coachingHistoryBatch.batchKey, batchKey),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    },

    async findHistoryByIdentities(memberId, source, identities) {
      if (identities.length === 0) return [];
      const keys = [...new Set(identities.map((id) => id.externalKey))];
      const kinds = [...new Set(identities.map((id) => id.recordKind))];
      // Intentionally reads tombstones too so stale resends cannot resurrect deletions.
      const candidates = await repositoryQueries(db)
        .select()
        .from(coachingHistoryRecord)
        .where(
          and(
            eq(coachingHistoryRecord.memberId, memberId),
            eq(coachingHistoryRecord.source, source),
            inArray(coachingHistoryRecord.recordKind, kinds),
            inArray(coachingHistoryRecord.externalKey, keys),
          ),
        );
      const wanted = new Set(
        identities.map((id) => `${id.recordKind}:${id.externalKey}`),
      );
      return candidates.filter((row) =>
        wanted.has(`${row.recordKind}:${row.externalKey}`),
      );
    },

    async listLiveHistoryForRange(memberId, from, to) {
      const predicates = [
        eq(coachingHistoryRecord.memberId, memberId),
        notDeleted(coachingHistoryRecord),
      ];
      if (from) predicates.push(gte(coachingHistoryRecord.date, from));
      if (to) predicates.push(lte(coachingHistoryRecord.date, to));
      return repositoryQueries(db)
        .select()
        .from(coachingHistoryRecord)
        .where(and(...predicates))
        .orderBy(
          asc(coachingHistoryRecord.date),
          asc(coachingHistoryRecord.sourcePrecedenceRank),
          asc(coachingHistoryRecord.source),
          asc(coachingHistoryRecord.externalKey),
        );
    },

    async listLiveHistoryForDeleteRange(
      memberId,
      source,
      recordKinds,
      from,
      to,
    ) {
      return repositoryQueries(db)
        .select()
        .from(coachingHistoryRecord)
        .where(
          and(
            eq(coachingHistoryRecord.memberId, memberId),
            eq(coachingHistoryRecord.source, source),
            inArray(coachingHistoryRecord.recordKind, [...recordKinds]),
            gte(coachingHistoryRecord.date, from),
            lte(coachingHistoryRecord.date, to),
            notDeleted(coachingHistoryRecord),
          ),
        );
    },

    async readHistoryPage(query) {
      const predicates = [eq(coachingHistoryRecord.memberId, query.memberId)];
      if (!query.includeDeleted) {
        predicates.push(notDeleted(coachingHistoryRecord));
      }
      if (query.recordKinds && query.recordKinds.length > 0) {
        predicates.push(
          inArray(coachingHistoryRecord.recordKind, [...query.recordKinds]),
        );
      }
      if (query.source) {
        predicates.push(eq(coachingHistoryRecord.source, query.source));
      }
      if (query.from) {
        predicates.push(gte(coachingHistoryRecord.date, query.from));
      }
      if (query.to) {
        predicates.push(lte(coachingHistoryRecord.date, query.to));
      }
      if (query.cursor) {
        const c = query.cursor;
        predicates.push(
          or(
            sql`${coachingHistoryRecord.date} < ${c.date}`,
            and(
              eq(coachingHistoryRecord.date, c.date),
              sql`(${coachingHistoryRecord.recordKind}, ${coachingHistoryRecord.source}, ${coachingHistoryRecord.externalKey}) > (${c.recordKind}, ${c.source}, ${c.externalKey})`,
            ),
          )!,
        );
      }

      // When includeDeleted is true, tombstones are explicitly requested by caller.
      const rows = await repositoryQueries(db)
        .select()
        .from(coachingHistoryRecord)
        .where(and(...predicates))
        .orderBy(
          desc(coachingHistoryRecord.date),
          asc(coachingHistoryRecord.recordKind),
          asc(coachingHistoryRecord.source),
          asc(coachingHistoryRecord.externalKey),
        )
        .limit(query.limit + 1);

      const hasMore = rows.length > query.limit;
      return {
        rows: hasMore ? rows.slice(0, query.limit) : rows,
        hasMore,
      };
    },

    async getHistorySummary(memberId) {
      const result = await repositoryQueries(db).execute<{
        recordKind: CoachingHistoryRecordKind;
        cnt: number;
        minDate: string | null;
        maxDate: string | null;
      }>(sql`
        SELECT
          r."recordKind" AS "recordKind",
          count(*)::int AS cnt,
          min(r.date) AS "minDate",
          max(r.date) AS "maxDate"
        FROM "CoachingHistoryRecord" r
        WHERE r."memberId" = ${memberId}
          AND ${notDeleted("r")}
        GROUP BY r."recordKind"
      `);

      const counts: Record<CoachingHistoryRecordKind, number> = {
        daily_intake: 0,
        food_entry: 0,
        body_measurement: 0,
        target_snapshot: 0,
        trend_benchmark: 0,
        expenditure_benchmark: 0,
      };
      let earliestDate: string | null = null;
      let latestDate: string | null = null;
      let total = 0;

      for (const row of result.rows) {
        counts[row.recordKind] = row.cnt;
        total += row.cnt;
        if (row.minDate && (!earliestDate || row.minDate < earliestDate)) {
          earliestDate = row.minDate;
        }
        if (row.maxDate && (!latestDate || row.maxDate > latestDate)) {
          latestDate = row.maxDate;
        }
      }

      return {
        hasHistoricalData: total > 0,
        earliestDate,
        latestDate,
        dailyIntakeCount: counts.daily_intake,
        foodEntryCount: counts.food_entry,
        bodyMeasurementCount: counts.body_measurement,
        targetSnapshotCount: counts.target_snapshot,
        trendBenchmarkCount: counts.trend_benchmark,
        expenditureBenchmarkCount: counts.expenditure_benchmark,
      };
    },

    async commitHistoryUpsertBatch({ upserts, batch }) {
      const now = new Date();
      await repositoryTransaction(db, async (tx) => {
        for (const row of upserts) {
          await tx
            .insert(coachingHistoryRecord)
            .values({
              memberId: row.memberId,
              recordKind: row.recordKind,
              date: row.date,
              source: row.source,
              externalKey: row.externalKey,
              sourcePrecedenceRank: row.sourcePrecedenceRank,
              payload: row.payload,
              payloadHash: row.payloadHash,
              provenanceNote: row.provenanceNote,
              batchKey: row.batchKey,
              revision: row.revision,
              deletedAt: null,
              tombstoneReason: null,
            })
            .onConflictDoUpdate({
              target: [
                coachingHistoryRecord.memberId,
                coachingHistoryRecord.recordKind,
                coachingHistoryRecord.source,
                coachingHistoryRecord.externalKey,
              ],
              set: {
                date: row.date,
                sourcePrecedenceRank: row.sourcePrecedenceRank,
                payload: row.payload,
                payloadHash: row.payloadHash,
                provenanceNote: row.provenanceNote,
                batchKey: row.batchKey,
                revision: row.revision,
                ...(row.restore
                  ? { deletedAt: null, tombstoneReason: null }
                  : {}),
                updatedAt: now,
              },
            });
        }

        await tx.insert(coachingHistoryBatch).values({
          memberId: batch.memberId,
          batchKey: batch.batchKey,
          source: batch.source,
          requestHash: batch.requestHash,
          affectedFrom: batch.affectedFrom,
          affectedTo: batch.affectedTo,
          counts: batch.counts,
          recomputedDays: batch.recomputedDays,
          actorUserId: batch.actorUserId,
          oauthClientId: batch.oauthClientId,
        });
      });
    },

    async commitHistoryDeleteBatch({
      memberId,
      source,
      identities,
      reason,
      batchKey,
      deletedAt,
      batch,
    }) {
      await repositoryTransaction(db, async (tx) => {
        for (const identity of identities) {
          await tx
            .update(coachingHistoryRecord)
            .set({
              deletedAt,
              tombstoneReason: reason,
              batchKey,
              revision: sql`${coachingHistoryRecord.revision} + 1`,
              updatedAt: deletedAt,
            })
            .where(
              and(
                eq(coachingHistoryRecord.memberId, memberId),
                eq(coachingHistoryRecord.source, source),
                eq(coachingHistoryRecord.recordKind, identity.recordKind),
                eq(coachingHistoryRecord.externalKey, identity.externalKey),
                notDeleted(coachingHistoryRecord),
              ),
            );
        }

        await tx.insert(coachingHistoryBatch).values({
          memberId: batch.memberId,
          batchKey: batch.batchKey,
          source: batch.source,
          requestHash: batch.requestHash,
          affectedFrom: batch.affectedFrom,
          affectedTo: batch.affectedTo,
          counts: batch.counts,
          recomputedDays: batch.recomputedDays,
          actorUserId: batch.actorUserId,
          oauthClientId: batch.oauthClientId,
        });
      });
    },

    async updateHistoryBatchRecomputedDays(memberId, batchKey, recomputedDays) {
      await repositoryQueries(db)
        .update(coachingHistoryBatch)
        .set({ recomputedDays, updatedAt: new Date() })
        .where(
          and(
            eq(coachingHistoryBatch.memberId, memberId),
            eq(coachingHistoryBatch.batchKey, batchKey),
          ),
        );
    },
  };
}
