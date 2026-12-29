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
import {
  and,
  asc,
  desc,
  eq,
  gte,
  lt,
  inArray,
  lte,
  or,
  sql,
} from "drizzle-orm";

import type { ComputedDayState, DiaryDayInput } from "~/lib/coaching-algorithm";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  repositoryTransaction,
  repositoryTransactionDatabase,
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
  coachingReplayState,
  type CoachingCheckInRow,
  type CoachingDailyStatePayload,
  type CoachingDailyStateRow,
  type CoachingDayReviewRow,
  type CoachingDiaryDayRow,
  type CoachingHistoryBatchRow,
  type CoachingHistoryRecordRow,
  type CoachingProgramRow,
  type CoachingReplayStateRow,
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
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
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
    note?: string | null;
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
    replayRevision: string | null,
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
    replay?: {
      expectedToken: string | null;
      firstDate: string;
      throughDate: string;
      computedOn: string;
      algorithmVersion: string;
    },
  ): Promise<void>;
  getReplayState?(
    memberId: LedgerPartyId,
  ): Promise<(CoachingReplayStateRow & { writeToken: string }) | null>;
  hasPendingCoachingInputs?(
    memberId: LedgerPartyId,
    now: Date,
  ): Promise<boolean>;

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
  withHistoryBatchLock?<T>(
    memberId: LedgerPartyId,
    run: (repo: CoachingRepository) => Promise<T>,
  ): Promise<T>;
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

export async function markMemberReplayDirty(
  db: RepositoryQueryInput,
  memberId: LedgerPartyId,
  date: string,
) {
  await repositoryQueries(db)
    .insert(coachingReplayState)
    .values({ memberId, algorithmVersion: "", earliestDirtyDate: date })
    .onConflictDoUpdate({
      target: coachingReplayState.memberId,
      set: {
        earliestDirtyDate: sql`LEAST(${coachingReplayState.earliestDirtyDate}, ${date})`,
        updatedAt: sql`GREATEST(clock_timestamp(), ${coachingReplayState.updatedAt} + interval '1 microsecond')`,
      },
    });
}

export function createPostgresCoachingRepository(
  db: Database,
): CoachingRepository & Required<Pick<CoachingRepository, "getReplayState">> {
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
          await markMemberReplayDirty(tx, input.memberId, input.effectiveFrom);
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
        await markMemberReplayDirty(tx, input.memberId, input.effectiveFrom);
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
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${input.memberId}::text, 0))`,
        );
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
          await markMemberReplayDirty(tx, input.memberId, input.date);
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
        await markMemberReplayDirty(tx, input.memberId, input.date);
        return inserted!;
      });
    },

    async clearDayReview(memberId, date) {
      return repositoryTransaction(db, async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${memberId}::text, 0))`,
        );
        const deleted = await tx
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
        if (deleted.length > 0) await markMemberReplayDirty(tx, memberId, date);
        return deleted.length > 0;
      });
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
      return limit == null ? await query : await query.limit(limit);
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

    async upsertCheckIn(input, replayRevision) {
      return repositoryTransaction(db, async (tx) => {
        // Weight uploads hold this lock in shared mode and may scrub old check-ins.
        await advisoryXactLock(tx, "health-member", input.memberId);
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${input.memberId}::text, 0))`,
        );
        if (
          replayRevision === null ||
          (await memberReplayRevision(tx, input.memberId, true)) !==
            replayRevision
        )
          throw createAppError(
            "RECORD_WORK_STALE",
            "Health evidence changed. Refresh the check-in before deciding.",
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
          await markMemberReplayDirty(tx, input.memberId, input.checkInDate);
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
        await markMemberReplayDirty(tx, input.memberId, input.checkInDate);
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

    async upsertDailyStates(memberId, states, revision, replay) {
      if ((states.length === 0 && !replay) || revision == null) return;
      const now = new Date();
      await repositoryTransaction(db, async (tx) => {
        if ((await memberReplayRevision(tx, memberId, true)) !== revision)
          return;
        if (replay) {
          const [current] = await tx
            .select({
              token: sql<string>`${coachingReplayState.updatedAt}::text`,
              dirtyFrom: coachingReplayState.earliestDirtyDate,
            })
            .from(coachingReplayState)
            .where(eq(coachingReplayState.memberId, memberId))
            .for("update");
          if ((current?.token ?? null) !== replay.expectedToken) return;

          const metadata = {
            algorithmVersion: replay.algorithmVersion,
            lastComputedRevision: `${revision}|${replay.computedOn}`,
            computedThroughDate: replay.throughDate,
            earliestDirtyDate:
              current?.dirtyFrom && current.dirtyFrom > replay.throughDate
                ? current.dirtyFrom
                : null,
          };
          if (current) {
            await tx
              .update(coachingReplayState)
              .set({
                ...metadata,
                updatedAt: sql`GREATEST(clock_timestamp(), ${coachingReplayState.updatedAt} + interval '1 microsecond')`,
              })
              .where(eq(coachingReplayState.memberId, memberId));
          } else {
            const inserted = await tx
              .insert(coachingReplayState)
              .values({ memberId, ...metadata })
              .onConflictDoNothing()
              .returning({ memberId: coachingReplayState.memberId });
            if (inserted.length === 0) return;
          }
          await tx
            .delete(coachingDailyState)
            .where(
              and(
                eq(coachingDailyState.memberId, memberId),
                lt(coachingDailyState.date, replay.firstDate),
              ),
            );
        }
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
                revision,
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
                payload: {
                  needsReview: s.needsReview,
                  reviewReason: s.reviewReason,
                  eatenFoodCount: s.eatenFoodCount,
                  plannedFoodCount: s.plannedFoodCount,
                  skippedFoodCount: s.skippedFoodCount,
                  expenditureStatus: s.expenditureStatus,
                  lastExpenditureUpdateDate: s.lastExpenditureUpdateDate,
                  updateBreakdown: s.updateBreakdown,
                  wasInnovationClipped: s.wasInnovationClipped,
                  benchmarks: s.benchmarks,
                } satisfies CoachingDailyStatePayload,
                computedAt: now,
              })),
            )
            .onConflictDoUpdate({
              target: [coachingDailyState.memberId, coachingDailyState.date],
              set: {
                algorithmVersion: sql`excluded."algorithmVersion"`,
                revision: sql`excluded."revision"`,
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
                payload: sql`excluded."payload"`,
                computedAt: now,
                updatedAt: now,
              },
            });
        }
      });
    },

    async getReplayState(memberId) {
      const [row] = await repositoryQueries(db)
        .select({
          state: coachingReplayState,
          writeToken: sql<string>`${coachingReplayState.updatedAt}::text`,
        })
        .from(coachingReplayState)
        .where(eq(coachingReplayState.memberId, memberId))
        .limit(1);
      return row ? { ...row.state, writeToken: row.writeToken } : null;
    },

    async hasPendingCoachingInputs(memberId, now) {
      const result = await repositoryQueries(db).execute<{ pending: boolean }>(
        sql`SELECT (
          EXISTS (
            SELECT 1 FROM "DerivedDirtyTarget"
            WHERE compute IN ('table:Meal', 'table:MealFoodEntry', 'table:MealRecipe', 'table:Product')
          )
          OR EXISTS (
            SELECT 1 FROM "CoachingDiaryDay"
            WHERE "memberId" = ${memberId}
              AND "settlesAt" IS NOT NULL
              AND "settlesAt" <= ${now}
          )
        ) AS pending`,
      );
      return result.rows[0]?.pending === true;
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

    async withHistoryBatchLock(memberId, run) {
      return repositoryTransactionDatabase(db, async (tx) => {
        await repositoryQueries(tx).execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${memberId}::text, 0))`,
        );
        return run(createPostgresCoachingRepository(tx));
      });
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
        if (batch.affectedFrom)
          await markMemberReplayDirty(tx, batch.memberId, batch.affectedFrom);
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
        if (batch.affectedFrom)
          await markMemberReplayDirty(tx, batch.memberId, batch.affectedFrom);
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

/**
 * Mark coaching replay dirty for members whose Meal/Diary inputs changed in a
 * `derived.drain` batch, so `derived_catch_up` refreshes persisted `CoachingDailyState`
 * off the request path. Non-diary `Product` edits (purchase imports, inventory, pricing)
 * are ignored unless the product is referenced by a live `MealFoodEntry`.
 */
export async function markCoachingReplayDirtyForTables(
  db: Database,
  writes: readonly {
    table: string;
    ids: readonly string[];
    previous?: Readonly<Record<string, readonly string[]>> | null;
  }[],
  broadTables: readonly string[] = [],
): Promise<boolean> {
  const q = repositoryQueries(db);
  let dirty = false;
  let earliestDate: string | null = null;
  let allMembers = false;
  const affectedMemberIds = new Set<string>();

  for (const write of writes) {
    const isBroad = broadTables.includes(write.table);
    if (write.table === "Meal") {
      dirty = true;
      allMembers = true;
      if (!isBroad && write.ids.length > 0) {
        const res = await q.execute<{ minDate: string | null }>(sql`
          SELECT min(m.date)::text AS "minDate"
          FROM "Meal" m
          WHERE m.id = ANY(${uuidArrayParam(write.ids)})
        `);
        const d = res.rows[0]?.minDate ?? null;
        if (d && (earliestDate === null || d < earliestDate)) earliestDate = d;
        else if (!d) earliestDate = "0001-01-01";
      } else {
        earliestDate = "0001-01-01";
      }
    } else if (write.table === "MealFoodEntry") {
      dirty = true;
      if (!isBroad && write.ids.length > 0) {
        const res = await q.execute<{
          memberId: string;
          minDate: string | null;
          resolved: number;
        }>(sql`
          SELECT mfe."ledgerPartyId"::text AS "memberId", min(m.date)::text AS "minDate",
                 count(DISTINCT mfe.id) FILTER (WHERE m.date IS NOT NULL)::int AS resolved
          FROM "MealFoodEntry" mfe
          LEFT JOIN "Meal" m ON m.id = mfe."mealId"
          WHERE mfe.id = ANY(${uuidArrayParam(write.ids)})
          GROUP BY mfe."ledgerPartyId"
        `);
        if (
          res.rows.reduce((count, row) => count + row.resolved, 0) !==
          new Set(write.ids).size
        ) {
          allMembers = true;
          earliestDate = "0001-01-01";
        } else {
          for (const row of res.rows) {
            affectedMemberIds.add(row.memberId);
            if (
              row.minDate &&
              (earliestDate === null || row.minDate < earliestDate)
            )
              earliestDate = row.minDate;
          }
        }
      } else {
        allMembers = true;
        earliestDate = "0001-01-01";
      }
    } else if (write.table === "MealRecipe") {
      dirty = true;
      allMembers = true;
      if (!isBroad && write.ids.length > 0) {
        const res = await q.execute<{ minDate: string | null }>(sql`
          SELECT min(m.date)::text AS "minDate"
          FROM "MealRecipe" mr
          JOIN "Meal" m ON m.id = mr."mealId"
          WHERE mr.id = ANY(${uuidArrayParam(write.ids)})
        `);
        const d = res.rows[0]?.minDate ?? null;
        if (d && (earliestDate === null || d < earliestDate)) earliestDate = d;
        else if (!d) earliestDate = "0001-01-01";
      } else {
        earliestDate = "0001-01-01";
      }
    } else if (write.table === "Recipe") {
      dirty = true;
      allMembers = true;
      earliestDate = "0001-01-01";
    } else if (write.table === "Product") {
      if (isBroad) {
        dirty = true;
        allMembers = true;
        earliestDate = "0001-01-01";
      } else if (write.ids.length > 0) {
        const res = await q.execute<{
          memberId: string;
          minDate: string | null;
        }>(sql`
          SELECT mfe."ledgerPartyId"::text AS "memberId", min(m.date)::text AS "minDate"
          FROM "MealFoodEntry" mfe
          JOIN "Meal" m ON m.id = mfe."mealId" AND ${notDeleted("m")}
          LEFT JOIN "Ingredient" i ON i.id = mfe."ingredientId" AND ${notDeleted("i")}
          WHERE (
            mfe."productId" = ANY(${uuidArrayParam(write.ids)})
            -- includes-deleted: a retired linked product still invalidates diary evidence
            OR EXISTS (
              SELECT 1 FROM "Product" p
              WHERE p.id = ANY(${uuidArrayParam(write.ids)})
                AND p."ingredientId" IN (i.id, i."derivedFromIngredientId")
            )
            OR i.id = ANY(${uuidArrayParam(write.previous?.ingredientId ?? [])})
            OR i."derivedFromIngredientId" = ANY(${uuidArrayParam(write.previous?.ingredientId ?? [])})
          )
            AND ${notDeleted("mfe")}
          GROUP BY mfe."ledgerPartyId"
        `);
        for (const row of res.rows) {
          dirty = true;
          affectedMemberIds.add(row.memberId);
          if (
            row.minDate &&
            (earliestDate === null || row.minDate < earliestDate)
          )
            earliestDate = row.minDate;
        }
      }
    }
  }

  if (!dirty) return false;
  const dirtyDate = earliestDate ?? "0001-01-01";
  const memberFilter =
    !allMembers && affectedMemberIds.size > 0
      ? sql`WHERE "memberId" = ANY(${uuidArrayParam([...affectedMemberIds])})`
      : sql``;
  await q.execute(sql`
    UPDATE "CoachingReplayState"
    SET "earliestDirtyDate" = CASE
          WHEN "earliestDirtyDate" IS NULL THEN ${dirtyDate}
          ELSE LEAST("earliestDirtyDate", ${dirtyDate})
        END,
        "updatedAt" = GREATEST(clock_timestamp(), "updatedAt" + interval '1 microsecond')
    ${memberFilter}
  `);
  return true;
}

/** Members whose persisted `CoachingDailyState` has pending dirty days. */
export async function listDirtyCoachingMembers(
  db: Database,
  throughDate: string,
): Promise<ResolvedCoachingMember[]> {
  const result = await repositoryQueries(db).execute<{
    id: string;
    shortcode: string;
    name: string;
  }>(sql`
    SELECT lp.id::text AS id, lp.shortcode, lp.name
    FROM "CoachingReplayState" crs
    JOIN "LedgerParty" lp ON lp.id = crs."memberId" AND ${notDeleted("lp")}
    WHERE crs."earliestDirtyDate" <= ${throughDate}
  `);
  return result.rows.map((row) => ({
    id: parseEntityId("ledgerParty", row.id),
    shortcode: parseShortcodeFor("ledgerParty", row.shortcode),
    name: row.name,
    isOwner: true,
  }));
}
