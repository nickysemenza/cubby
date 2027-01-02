import {
  COACHING_ALGORITHM_VERSION,
  coachingCheckInOutSchema,
  coachingOverviewOutSchema,
  readCoachingSummaryOutSchema,
  upsertCoachingHistoryBatchInputSchema,
  type CoachingDailyStateOut,
  type CoachingHistoryBatchCounts,
  type CoachingHistoryRecordKind,
  type CoachingHistorySummaryOut,
  type SaveCoachingProgramInput,
} from "@cubby/schemas/coaching";
import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type LedgerPartyShortcode,
  type UserId,
} from "@cubby/schemas/identifiers";
import {
  buildNutrition,
  type MeasureEstimate,
  withMacros,
} from "@cubby/schemas/nutrition";
import { describe, expect, it, vi } from "vite-plus/test";

import type {
  CoachingCheckInRow,
  CoachingDailyStateRow,
  CoachingDayReviewRow,
  CoachingDiaryDayRow,
  CoachingHistoryBatchRow,
  CoachingHistoryRecordRow,
  CoachingProgramRow,
  CoachingRepository,
  ResolvedCoachingMember,
} from "~/domains/coaching/server/repo/coaching";
import {
  createCoachingService,
  type MealNutritionRangeOut,
} from "~/domains/coaching/server/service/coaching.service";
import { enumeratePlainDates } from "~/lib/coaching-algorithm";
import { shiftPlainDate } from "~/lib/household-date";
import { aggregateTotals } from "~/lib/nutrition-estimates";
import { AppError, createAppError } from "~/server/errors/app-error";
import { memberSessionAgent } from "~/server/lib/member-actor";

const MEMBER_A_ID = parseEntityId(
  "ledgerParty",
  "00000000-0000-4000-8000-000000000101",
);
const MEMBER_A_CODE = parseShortcodeFor("ledgerParty", "LPY-AAAA");
const USER_A_ID = "user-alpha" as UserId;

const MEMBER_B_ID = parseEntityId(
  "ledgerParty",
  "00000000-0000-4000-8000-000000000202",
);
const MEMBER_B_CODE = parseShortcodeFor("ledgerParty", "LPY-BBBB");
const USER_B_ID = "user-beta" as UserId;

const MAINTAIN_PROGRAM = {
  goalKind: "maintain",
  weeklyRatePct: 0,
  calorieFloorKcal: 1200,
  proteinTargetMode: "g_per_kg",
  proteinTargetValue: 1.6,
  fatSharePct: 28,
  dayDistribution: { mode: "even" },
  checkInWeekday: 1,
  coachingMode: "adaptive",
} satisfies SaveCoachingProgramInput;

function makeInMemoryCoachingRepo() {
  const members: Array<{
    id: LedgerPartyId;
    shortcode: LedgerPartyShortcode;
    name: string;
    userId: UserId;
  }> = [
    {
      id: MEMBER_A_ID,
      shortcode: MEMBER_A_CODE,
      name: "Alex",
      userId: USER_A_ID,
    },
    {
      id: MEMBER_B_ID,
      shortcode: MEMBER_B_CODE,
      name: "Sam",
      userId: USER_B_ID,
    },
  ];

  const programs: CoachingProgramRow[] = [];
  const dayReviews: CoachingDayReviewRow[] = [];
  const checkIns: CoachingCheckInRow[] = [];
  const dailyStates = new Map<string, CoachingDailyStateRow>();
  const historyRecords = new Map<string, CoachingHistoryRecordRow>();
  const historyBatches = new Map<string, CoachingHistoryBatchRow>();
  const diaryCache = new Map<string, CoachingDiaryDayRow>();
  const dailyStateWrites: string[] = [];
  let seq = 1;
  const nextId = () =>
    `00000000-0000-4000-8000-${String(seq++).padStart(12, "0")}`;

  const historyKey = (
    memberId: LedgerPartyId,
    recordKind: CoachingHistoryRecordKind,
    source: string,
    externalKey: string,
  ) => `${memberId}|${recordKind}|${source}|${externalKey}`;

  const repo: CoachingRepository = {
    async getReplayRevision() {
      return "fixture-revision";
    },
    async getReplayState() {
      return null;
    },
    async resolveMember(
      actor: ActorContext,
      memberShortcode?: LedgerPartyShortcode,
    ): Promise<ResolvedCoachingMember> {
      const current = members.find((m) => m.userId === actor.userId) ?? null;
      if (!memberShortcode) {
        if (!current) {
          throw createAppError(
            "HOUSEHOLD_MEMBER_REQUIRED",
            "No member linked.",
          );
        }
        return {
          id: current.id,
          shortcode: current.shortcode,
          name: current.name,
          isOwner: true,
        };
      }
      const target = members.find((m) => m.shortcode === memberShortcode);
      if (!target) {
        throw createAppError("LEDGER_PARTY_NOT_FOUND", "Member not found.");
      }
      return {
        id: target.id,
        shortcode: target.shortcode,
        name: target.name,
        isOwner: current?.id === target.id,
      };
    },

    async listPrograms(memberId) {
      return programs
        .filter((p) => p.memberId === memberId && p.deletedAt == null)
        .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
    },

    async upsertProgram(input, previousProgramCloseDate) {
      const now = new Date();
      const existing = programs.find(
        (p) =>
          p.memberId === input.memberId &&
          p.effectiveFrom === input.effectiveFrom &&
          p.deletedAt == null,
      );
      if (existing) {
        Object.assign(existing, input, { updatedAt: now });
        return existing;
      }
      const next = programs
        .filter(
          (p) =>
            p.memberId === input.memberId &&
            p.deletedAt == null &&
            p.effectiveFrom > input.effectiveFrom,
        )
        .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))[0];
      if (previousProgramCloseDate != null) {
        for (const p of programs) {
          if (
            p.memberId === input.memberId &&
            p.deletedAt == null &&
            (p.effectiveTo == null || p.effectiveTo >= input.effectiveFrom) &&
            p.effectiveFrom <= previousProgramCloseDate
          ) {
            p.effectiveTo = previousProgramCloseDate;
            p.updatedAt = now;
          }
        }
      }
      const created: CoachingProgramRow = {
        id: nextId(),
        ...input,
        effectiveTo: next ? shiftPlainDate(next.effectiveFrom, -1) : null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      programs.push(created);
      return created;
    },

    async listDayReviews(memberId, from, to) {
      return dayReviews
        .filter(
          (r) =>
            r.memberId === memberId &&
            r.deletedAt == null &&
            (!from || r.date >= from) &&
            (!to || r.date <= to),
        )
        .sort((a, b) => a.date.localeCompare(b.date));
    },

    async upsertDayReview(input) {
      const now = new Date();
      const existing = dayReviews.find(
        (r) =>
          r.memberId === input.memberId &&
          r.date === input.date &&
          r.deletedAt == null,
      );
      if (existing) {
        Object.assign(existing, input, {
          note: input.note === undefined ? existing.note : input.note,
          updatedAt: now,
        });
        return existing;
      }
      const created: CoachingDayReviewRow = {
        id: nextId(),
        ...input,
        note: input.note ?? null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      dayReviews.push(created);
      return created;
    },

    async clearDayReview(memberId, date) {
      const existing = dayReviews.find(
        (r) =>
          r.memberId === memberId && r.date === date && r.deletedAt == null,
      );
      if (!existing) return false;
      existing.deletedAt = new Date();
      return true;
    },

    async listCheckIns(memberId, limit) {
      return checkIns
        .filter((c) => c.memberId === memberId && c.deletedAt == null)
        .sort((a, b) => b.checkInDate.localeCompare(a.checkInDate))
        .slice(0, limit);
    },

    async getCheckInByDate(memberId, checkInDate) {
      return (
        checkIns.find(
          (c) =>
            c.memberId === memberId &&
            c.checkInDate === checkInDate &&
            c.deletedAt == null,
        ) ?? null
      );
    },

    async upsertCheckIn(input) {
      const now = new Date();
      const existing = checkIns.find(
        (c) =>
          c.memberId === input.memberId &&
          c.checkInDate === input.checkInDate &&
          c.deletedAt == null,
      );
      if (existing && existing.status !== "proposed") return existing;
      if (existing) {
        Object.assign(existing, input, { updatedAt: now });
        return existing;
      }
      const created: CoachingCheckInRow = {
        id: nextId(),
        ...input,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      checkIns.push(created);
      return created;
    },

    async listDailyStates(memberId, from, to) {
      return [...dailyStates.values()]
        .filter(
          (s) => s.memberId === memberId && s.date >= from && s.date <= to,
        )
        .sort((a, b) => a.date.localeCompare(b.date));
    },

    async listDiaryDayCache(memberId, from, to) {
      return [...diaryCache.values()].filter(
        (r) => r.memberId === memberId && r.date >= from && r.date <= to,
      );
    },

    async upsertDiaryDayCache(memberId, rows) {
      const now = new Date();
      for (const row of rows) {
        const key = `${memberId}|${row.date}`;
        const existing = diaryCache.get(key);
        diaryCache.set(key, {
          id: existing?.id ?? nextId(),
          memberId,
          ...row,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        });
      }
    },

    async deleteDiaryDayCache(memberId, dates) {
      for (const date of dates) diaryCache.delete(`${memberId}|${date}`);
    },

    async upsertDailyStates(memberId, states) {
      const now = new Date();
      for (const s of states) {
        const key = `${memberId}|${s.date}`;
        dailyStateWrites.push(s.date);
        const existing = dailyStates.get(key);
        dailyStates.set(key, {
          id: existing?.id ?? nextId(),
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
          revision: null,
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
          },
          computedAt: now,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        });
      }
    },

    async getHistoryBatch(memberId, batchKey) {
      return historyBatches.get(`${memberId}|${batchKey}`) ?? null;
    },

    async findHistoryByIdentities(memberId, source, identities) {
      const out: CoachingHistoryRecordRow[] = [];
      for (const id of identities) {
        const row = historyRecords.get(
          historyKey(memberId, id.recordKind, source, id.externalKey),
        );
        if (row) out.push(row);
      }
      return out;
    },

    async listLiveHistoryForRange(memberId, from, to) {
      return [...historyRecords.values()]
        .filter(
          (r) =>
            r.memberId === memberId &&
            r.deletedAt == null &&
            (!from || r.date >= from) &&
            (!to || r.date <= to),
        )
        .sort(
          (a, b) =>
            a.date.localeCompare(b.date) ||
            a.sourcePrecedenceRank - b.sourcePrecedenceRank ||
            a.source.localeCompare(b.source) ||
            a.externalKey.localeCompare(b.externalKey),
        );
    },

    async listLiveHistoryForDeleteRange(
      memberId,
      source,
      recordKinds,
      from,
      to,
    ) {
      const kindSet = new Set(recordKinds);
      return [...historyRecords.values()].filter(
        (r) =>
          r.memberId === memberId &&
          r.source === source &&
          r.deletedAt == null &&
          kindSet.has(r.recordKind) &&
          r.date >= from &&
          r.date <= to,
      );
    },

    async readHistoryPage(query) {
      const kindSet = query.recordKinds ? new Set(query.recordKinds) : null;
      const filtered = [...historyRecords.values()]
        .filter((r) => {
          if (r.memberId !== query.memberId) return false;
          if (!query.includeDeleted && r.deletedAt != null) return false;
          if (kindSet && !kindSet.has(r.recordKind)) return false;
          if (query.source && r.source !== query.source) return false;
          if (query.from && r.date < query.from) return false;
          if (query.to && r.date > query.to) return false;
          if (query.cursor) {
            const c = query.cursor;
            if (r.date > c.date) return false;
            if (r.date === c.date) {
              const cmp =
                r.recordKind.localeCompare(c.recordKind) ||
                r.source.localeCompare(c.source) ||
                r.externalKey.localeCompare(c.externalKey);
              if (cmp <= 0) return false;
            }
          }
          return true;
        })
        .sort(
          (a, b) =>
            b.date.localeCompare(a.date) ||
            a.recordKind.localeCompare(b.recordKind) ||
            a.source.localeCompare(b.source) ||
            a.externalKey.localeCompare(b.externalKey),
        );
      const hasMore = filtered.length > query.limit;
      return {
        rows: hasMore ? filtered.slice(0, query.limit) : filtered,
        hasMore,
      };
    },

    async getHistorySummary(memberId): Promise<CoachingHistorySummaryOut> {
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
      for (const r of historyRecords.values()) {
        if (r.memberId !== memberId || r.deletedAt != null) continue;
        counts[r.recordKind]++;
        total++;
        if (!earliestDate || r.date < earliestDate) earliestDate = r.date;
        if (!latestDate || r.date > latestDate) latestDate = r.date;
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
      for (const row of upserts) {
        const key = historyKey(
          row.memberId,
          row.recordKind,
          row.source,
          row.externalKey,
        );
        const existing = historyRecords.get(key);
        historyRecords.set(key, {
          id: existing?.id ?? nextId(),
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
          tombstoneReason: row.restore
            ? null
            : (existing?.tombstoneReason ?? null),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          deletedAt: row.restore ? null : (existing?.deletedAt ?? null),
        });
      }
      historyBatches.set(`${batch.memberId}|${batch.batchKey}`, {
        id: nextId(),
        ...batch,
        createdAt: now,
        updatedAt: now,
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
      for (const id of identities) {
        const key = historyKey(memberId, id.recordKind, source, id.externalKey);
        const existing = historyRecords.get(key);
        if (existing && existing.deletedAt == null) {
          existing.deletedAt = deletedAt;
          existing.tombstoneReason = reason;
          existing.batchKey = batchKey;
          existing.revision += 1;
          existing.updatedAt = deletedAt;
        }
      }
      historyBatches.set(`${batch.memberId}|${batch.batchKey}`, {
        id: nextId(),
        ...batch,
        createdAt: deletedAt,
        updatedAt: deletedAt,
      });
    },

    async updateHistoryBatchRecomputedDays(memberId, batchKey, recomputedDays) {
      const b = historyBatches.get(`${memberId}|${batchKey}`);
      if (b) b.recomputedDays = recomputedDays;
    },
  };

  return {
    repo,
    diaryCache,
    dailyStateWrites,
    dailyStates,
    checkIns,
    historyRecords,
    historyBatches,
  };
}

function makeNutritionDay(
  memberCode: LedgerPartyShortcode,
  memberName: string,
  date: string,
  kcal: number,
  foods: Array<{
    name: string;
    state: "planned" | "logged" | "assumed" | "skipped";
    isEstimate?: boolean;
  }>,
): MealNutritionRangeOut {
  const totals = withMacros({
    cost: { status: "unavailable", reason: "no_data" },
    nutrition: buildNutrition((key) => {
      if (key === "kcal") {
        return {
          status: "complete",
          lower: kcal,
          upper: null,
          coverage: { covered: 1, total: 1 },
        };
      }
      if (key === "protein") {
        return {
          status: "complete",
          lower: 150,
          upper: null,
          coverage: { covered: 1, total: 1 },
        };
      }
      return { status: "unavailable", reason: "no_data" };
    }),
  });

  const mealObj = {
    id: parseShortcodeFor("meal", "MEL-2222"),
    date,
    name: "Dinner",
    mealType: "dinner" as const,
    // No envelope decision: the stored meal type applies.
    fields: { mealType: { result: { kind: "missing" as const } } },
  };

  return {
    asOf: new Date(),
    nextTransitionAt: null,
    meals: [mealObj as unknown as MealNutritionRangeOut["meals"][number]],
    people: [
      {
        eater: { id: memberCode, name: memberName },
        totals,
        projectedTotals: totals,
        projectedHasEstimates: false,
        nextTransitionAt: null,
        hasEstimates: foods.some((f) => f.isEstimate),
        meals: [],
        foods: foods.map((f, idx) => ({
          sourceKind: "manual" as const,
          id: `00000000-0000-4000-8000-00000000090${idx}` as never,
          meal: mealObj as never,
          name: f.name,
          amount: null,
          grams: null,
          weight: {
            status: "unavailable" as const,
            reason: "no_data" as const,
          },
          batchShare: {
            status: "unavailable" as const,
            reason: "no_data" as const,
          },
          totals,
          isEstimate: f.isEstimate ?? false,
          nutrients: { kcal },
          intakeState: f.state === "assumed" ? "assumed_eaten" : f.state,
        })) as unknown as MealNutritionRangeOut["people"][number]["foods"],
      },
    ],
  };
}

describe("coaching service, check-ins, access control, and historical MCP replay", () => {
  it("enforces owner-only writes, shared household reads, and unconditional member MCP health access", async () => {
    const store = makeInMemoryCoachingRepo();

    const requireHealthAccess = vi.fn<
      Parameters<typeof createCoachingService>[0]["requireHealthAccess"]
    >(async (actor, memberId, scope) => {
      if (scope === "history") {
        const ownerUser = memberId === MEMBER_A_ID ? USER_A_ID : USER_B_ID;
        if (actor.userId !== ownerUser) {
          throw createAppError(
            "HOUSEHOLD_MEMBER_REQUIRED",
            "Only the owner can modify this coaching profile.",
          );
        }
      }
    });
    const service = createCoachingService({
      repo: store.repo,
      isHealthConnected: async () => true,
      getHealthWeights: async () => new Map([["2026-01-20", 80.0]]),
      getNutritionRange: async () => new Map(),
      requireHealthAccess,
      now: () => new Date("2026-01-26T18:00:00Z"),
    });

    const ownerA = buildActorContext(USER_A_ID, "web");
    const partnerB = buildActorContext(USER_B_ID, "web");
    const mcpOwnerA = buildActorContext(USER_A_ID, "mcp", {
      oauthClientId: "mcp-client",
      agentId: memberSessionAgent("mcp-client"),
    });
    const mcpPartnerB = buildActorContext(USER_B_ID, "mcp", {
      oauthClientId: "mcp-client",
      agentId: memberSessionAgent("mcp-client"),
    });

    // Owner A configures their independent goal
    const savedA = await service.saveProgram(ownerA, {
      goalKind: "lose",
      weeklyRatePct: 0.5,
      initialExpenditureKcal: 2400,
      calorieFloorKcal: 1400,
      proteinTargetMode: "g_per_kg",
      proteinTargetValue: 1.8,
      fatSharePct: 28,
      dayDistribution: { mode: "even" },
      checkInWeekday: 1,
      coachingMode: "adaptive",
      cutoverDate: "2026-01-15",
    });
    expect(savedA.program.memberId).toBe(MEMBER_A_CODE);

    // Partner B configures their completely independent goal (gain, Friday check-in, later cutover)
    const savedB = await service.saveProgram(partnerB, {
      goalKind: "gain",
      weeklyRatePct: 0.25,
      initialExpenditureKcal: 2100,
      calorieFloorKcal: 1200,
      proteinTargetMode: "fixed_grams",
      proteinTargetValue: 130,
      fatSharePct: 30,
      dayDistribution: { mode: "even" },
      checkInWeekday: 5,
      coachingMode: "adaptive",
      cutoverDate: "2026-02-01",
    });
    expect(savedB.program.memberId).toBe(MEMBER_B_CODE);
    expect(savedB.program.goalKind).toBe("gain");

    // Partner B CAN read Owner A's coaching overview (shared household visibility)
    const sharedOverview = await service.getOverview(partnerB, {
      memberId: MEMBER_A_CODE,
      rangeDays: 14,
    });
    expect(sharedOverview.member.id).toBe(MEMBER_A_CODE);
    expect(sharedOverview.member.isOwner).toBe(false);
    expect(sharedOverview.program?.goalKind).toBe("lose");

    // Partner B CANNOT modify Owner A's program, day review, or check-in
    await expect(
      service.saveProgram(partnerB, {
        memberId: MEMBER_A_CODE,
        ...MAINTAIN_PROGRAM,
      }),
    ).rejects.toBeInstanceOf(AppError);

    await expect(
      service.saveDayReview(partnerB, {
        memberId: MEMBER_A_CODE,
        date: "2026-01-20",
        completeness: "fasting",
      }),
    ).rejects.toBeInstanceOf(AppError);

    // Any member MCP client can read summaries across the household
    const summary = await service.readSummary(mcpPartnerB, {
      memberId: MEMBER_A_CODE,
      includeBenchmarks: true,
    });
    expect(summary.memberId).toBe(MEMBER_A_CODE);

    // Partner B's MCP client CANNOT write Owner A's history
    await expect(
      service.upsertHistoryBatch(mcpPartnerB, {
        memberId: MEMBER_A_CODE,
        batchKey: "denied-batch",
        source: "prior_quick",
        sourcePrecedenceRank: 50,
        dryRun: false,
        allowRestore: false,
        recompute: true,
        records: [
          {
            date: "2026-01-10",
            externalKey: "2026-01-10",
            payload: {
              kind: "daily_intake",
              kcal: 2000,
              completeness: "complete",
              isEstimate: false,
            },
          },
        ],
      }),
    ).rejects.toBeInstanceOf(AppError);

    expect(requireHealthAccess).toHaveBeenCalledWith(
      mcpPartnerB,
      MEMBER_A_ID,
      "history",
    );

    // Owner A's connected agent changes the program as Owner A; a Cubby agent cannot
    const viaAgent = await service.saveProgram(mcpOwnerA, {
      memberId: MEMBER_A_CODE,
      ...MAINTAIN_PROGRAM,
    });
    expect(viaAgent.program.memberId).toBe(MEMBER_A_CODE);
    await expect(
      service.saveProgram(
        { ...ownerA, agentId: "pi:synthetic" },
        { memberId: MEMBER_A_CODE, ...MAINTAIN_PROGRAM },
      ),
    ).rejects.toBeInstanceOf(AppError);
  });

  it("persists check-in decisions and recomputes affected history on corrections without altering accepted targets", async () => {
    const store = makeInMemoryCoachingRepo();
    const dates = enumeratePlainDates("2026-01-01", "2026-01-26");
    const weights = new Map<string, number>();
    const nutrition = new Map<string, MealNutritionRangeOut>();
    for (let i = 0; i < dates.length; i++) {
      const d = dates[i]!;
      weights.set(d, 80 - i * 0.05);
      nutrition.set(
        d,
        makeNutritionDay(MEMBER_A_CODE, "Alex", d, 2000, [
          { name: "Breakfast", state: "logged" },
          { name: "Lunch", state: "assumed" },
          { name: "Dinner", state: "logged" },
          { name: "Dessert", state: "skipped" },
        ]),
      );
    }

    const service = createCoachingService({
      repo: store.repo,
      isHealthConnected: async () => true,
      getHealthWeights: async (_memberId, from, to) => {
        const out = new Map<string, number>();
        for (const [d, w] of weights.entries()) {
          if (d >= from && d <= to) out.set(d, w);
        }
        return out;
      },
      getNutritionRange: async (from, to) => {
        const out = new Map<string, MealNutritionRangeOut>();
        for (const [d, n] of nutrition.entries()) {
          if (d >= from && d <= to) out.set(d, n);
        }
        return out;
      },
      requireHealthAccess: async () => {},
      now: () => new Date("2026-01-26T18:00:00Z"),
    });

    const ownerA = buildActorContext(USER_A_ID, "web");
    await service.saveProgram(ownerA, {
      effectiveFrom: "2026-01-01",
      goalKind: "lose",
      weeklyRatePct: 0.5,
      initialExpenditureKcal: 2400,
      calorieFloorKcal: 1400,
      proteinTargetMode: "g_per_kg",
      proteinTargetValue: 1.8,
      fatSharePct: 28,
      dayDistribution: { mode: "even" },
      checkInWeekday: 1,
      coachingMode: "adaptive",
    });

    // Preview & accept Monday 2026-01-26 check-in
    const previewBefore = await service.previewCheckIn(ownerA, {
      checkInDate: "2026-01-26",
    });
    expect(previewBefore.existingDecision).toBeNull();
    expect(previewBefore.liveProposal.isHeld).toBe(false);
    await expect(
      service.decideCheckIn(ownerA, {
        checkInDate: "2026-01-26",
        decision: "accept",
        expectedPreviewFingerprint: "0".repeat(64),
      }),
    ).rejects.toThrow(/proposal changed/);

    const decided = await service.decideCheckIn(ownerA, {
      checkInDate: "2026-01-26",
      decision: "accept",
      expectedPreviewFingerprint: previewBefore.previewFingerprint,
    });
    expect(decided.status).toBe("accepted");
    expect(decided.algorithmVersion).toBe(COACHING_ALGORITHM_VERSION);
    const originalAcceptedKcal = decided.acceptedTargetKcal!;
    expect(originalAcceptedKcal).toBeGreaterThan(1400);

    // Now correct a week of past diary intake dramatically (say +600 kcal/day) and mark one day partial
    for (const d of enumeratePlainDates("2026-01-15", "2026-01-25")) {
      nutrition.set(
        d,
        makeNutritionDay(MEMBER_A_CODE, "Alex", d, 2600, [
          { name: "Meal", state: "logged" },
        ]),
      );
    }
    await service.saveDayReview(ownerA, {
      date: "2026-01-20",
      completeness: "partial",
      note: "Forgot dinner",
    });
    expect(
      (
        await service.saveDayReview(ownerA, {
          date: "2026-01-20",
          completeness: "partial",
        })
      ).review.note,
    ).toBe("Forgot dinner");

    // Recompute runs cleanly, and accepted check-in target MUST remain untouched!
    const previewAfter = await service.previewCheckIn(ownerA, {
      checkInDate: "2026-01-26",
    });
    expect(previewAfter.existingDecision?.acceptedTargetKcal).toBe(
      originalAcceptedKcal,
    );
    expect(previewAfter.recomputedDiffersFromDecision).toBe(true);
    expect(previewAfter.liveProposal.expenditureKcal!).toBeGreaterThan(
      decided.proposal.expenditureKcal!,
    );

    // Owner's active program still holds the accepted target, never silently overwritten
    const prog = await service.getProgram(ownerA, { includeHistory: false });
    expect(prog.active?.activeTargetKcal).toBe(originalAcceptedKcal);
    expect(
      await service.decideCheckIn(ownerA, {
        checkInDate: "2026-01-26",
        decision: "accept",
      }),
    ).toEqual(decided);
    expect(decided.proposal.windowTo).toBe("2026-01-25");
    const timeline = await service.getProgram(ownerA, { includeHistory: true });
    expect(timeline.history[0]?.effectiveFrom).toBe("2026-01-26");
    expect(timeline.history[1]?.effectiveTo).toBe("2026-01-25");
  });

  it("supports historical MCP batch dryRun, idempotent replay, conflict detection, corrections, tombstones, and rejects dietary mirrors", async () => {
    // Reject Apple Health dietary mirror sources at schema boundary
    const mirror = {
      memberId: MEMBER_A_CODE,
      batchKey: "mirror-1",
      source: "apple_health_dietary",
      records: [
        {
          date: "2026-01-10",
          externalKey: "2026-01-10",
          payload: {
            kind: "daily_intake",
            kcal: 2000,
            completeness: "complete",
            isEstimate: false,
          },
        },
      ],
    };
    const mirrorCheck = upsertCoachingHistoryBatchInputSchema.safeParse(mirror);
    expect(mirrorCheck.error?.issues.map((issue) => issue.path)).toEqual([
      ["source"],
    ]);
    expect(
      upsertCoachingHistoryBatchInputSchema.safeParse({
        ...mirror,
        source: "prior_quick",
      }).success,
    ).toBe(true);

    const store = makeInMemoryCoachingRepo();
    const service = createCoachingService({
      repo: store.repo,
      isHealthConnected: async () => true,
      getHealthWeights: async () => new Map(),
      getNutritionRange: async () => new Map(),
      requireHealthAccess: async () => {},
      now: () => new Date("2026-01-25T18:00:00Z"),
    });

    const mcpOwnerA = buildActorContext(USER_A_ID, "mcp", {
      oauthClientId: "mcp-history",
      agentId: memberSessionAgent("mcp-history"),
    });

    const batchInput = {
      memberId: MEMBER_A_CODE,
      batchKey: "hist-batch-001",
      source: "prior_tracker_quick",
      sourcePrecedenceRank: 40,
      dryRun: true,
      allowRestore: false,
      recompute: true,
      records: [
        {
          date: "2026-01-10",
          externalKey: "day-2026-01-10",
          payload: {
            kind: "daily_intake" as const,
            kcal: 2150,
            proteinG: 150,
            completeness: "complete" as const,
            isEstimate: false,
          },
        },
        {
          date: "2026-01-10",
          externalKey: "weight-2026-01-10",
          payload: {
            kind: "body_measurement" as const,
            weightKg: 79.2,
          },
        },
        {
          date: "2026-01-10",
          externalKey: "trend-2026-01-10",
          payload: {
            kind: "trend_benchmark" as const,
            trendWeightKg: 79.4,
          },
        },
      ],
    };

    // 1. Dry run previews counts without writing anything
    const dryReceipt = await service.upsertHistoryBatch(mcpOwnerA, batchInput);
    expect(dryReceipt.dryRun).toBe(true);
    expect(dryReceipt.replayed).toBe(false);
    expect(dryReceipt.counts).toEqual({
      total: 3,
      created: 3,
      updated: 0,
      unchanged: 0,
      deleted: 0,
      skippedTombstoned: 0,
    } satisfies CoachingHistoryBatchCounts);
    expect(store.historyRecords.size).toBe(0);
    expect(store.historyBatches.size).toBe(0);
    // Opaque receipt contains no raw health numbers (2150, 79.2, 79.4)
    const serializedReceipt = JSON.stringify(dryReceipt);
    expect(serializedReceipt).not.toContain("2150");
    expect(serializedReceipt).not.toContain("79.2");
    expect(serializedReceipt).not.toContain("79.4");

    // 2. Commit writes records and recomputes daily states
    const commit = vi.spyOn(store.repo, "commitHistoryUpsertBatch");
    const commitReceipt = await service.upsertHistoryBatch(mcpOwnerA, {
      ...batchInput,
      dryRun: false,
    });
    expect(commitReceipt.dryRun).toBe(false);
    expect(commitReceipt.replayed).toBe(false);
    expect(commitReceipt.counts.created).toBe(3);
    expect(commitReceipt.recomputedDays).toBeGreaterThan(0);
    expect(store.historyRecords.size).toBe(3);

    // 3. Exact replay of same batchKey returns replayed: true with zero duplicate writes
    const replayReceipt = await service.upsertHistoryBatch(mcpOwnerA, {
      ...batchInput,
      dryRun: false,
    });
    expect(replayReceipt.replayed).toBe(true);
    expect(replayReceipt.counts.created).toBe(3);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(store.historyRecords.size).toBe(3);

    // 4. Same batchKey with DIFFERENT payload is rejected as replay conflict
    await expect(
      service.upsertHistoryBatch(mcpOwnerA, {
        ...batchInput,
        dryRun: false,
        records: [
          {
            date: "2026-01-10",
            externalKey: "day-2026-01-10",
            payload: {
              kind: "daily_intake",
              kcal: 2200,
              completeness: "complete",
              isEstimate: false,
            },
          },
        ],
      }),
    ).rejects.toMatchObject({ reason: "RUN_OPERATION_REPLAY_CONFLICT" });

    // 5. Correction with a new batchKey updates in-place (revision -> 2)
    const correctionReceipt = await service.upsertHistoryBatch(mcpOwnerA, {
      ...batchInput,
      batchKey: "hist-batch-002-fix",
      dryRun: false,
      records: [
        {
          date: "2026-01-10",
          externalKey: "day-2026-01-10",
          payload: {
            kind: "daily_intake",
            kcal: 2300,
            proteinG: 160,
            completeness: "complete",
            isEstimate: false,
          },
        },
        batchInput.records[1]!, // unchanged!
      ],
    });
    expect(correctionReceipt.counts).toEqual({
      total: 2,
      created: 0,
      updated: 1,
      unchanged: 1,
      deleted: 0,
      skippedTombstoned: 0,
    });
    const correctedState = store.dailyStates.get(`${MEMBER_A_ID}|2026-01-10`);
    expect(correctedState?.intakeKcal).toBe(2300);

    // 6. Tombstone deletion removes record & derived effect AND prevents stale resend resurrection
    const deleteReceipt = await service.deleteHistoryBatch(mcpOwnerA, {
      memberId: MEMBER_A_CODE,
      batchKey: "hist-del-001",
      source: "prior_tracker_quick",
      reason: "Removed duplicate export day",
      dryRun: false,
      recompute: true,
      targets: {
        mode: "keys",
        keys: [{ recordKind: "daily_intake", externalKey: "day-2026-01-10" }],
      },
    });
    expect(deleteReceipt.counts.deleted).toBe(1);
    const afterDeleteState = store.dailyStates.get(`${MEMBER_A_ID}|2026-01-10`);
    expect(afterDeleteState?.intakeKcal).toBeNull();

    // Stale resend with new batchKey & allowRestore: false skips tombstoned identity
    const staleResend = await service.upsertHistoryBatch(mcpOwnerA, {
      ...batchInput,
      batchKey: "hist-batch-003-stale-resend",
      dryRun: false,
      allowRestore: false,
      records: [batchInput.records[0]!],
    });
    expect(staleResend.counts.skippedTombstoned).toBe(1);
    expect(staleResend.counts.created).toBe(0);
    expect(staleResend.counts.updated).toBe(0);

    // readHistory excludes tombstones by default, includes them with includeDeleted: true, and paginates
    const pageLive = await service.readHistory(mcpOwnerA, {
      memberId: MEMBER_A_CODE,
      includeDeleted: false,
      limit: 1,
    });
    expect(pageLive.items.map((item) => item.externalKey)).toEqual([
      "weight-2026-01-10",
    ]);
    expect(pageLive.nextCursor).not.toBeNull();
    const page2 = await service.readHistory(mcpOwnerA, {
      memberId: MEMBER_A_CODE,
      includeDeleted: false,
      limit: 10,
      cursor: pageLive.nextCursor!,
    });
    expect(page2.items.map((item) => item.externalKey)).toEqual([
      "trend-2026-01-10",
    ]);
    expect(page2.nextCursor).toBeNull();

    const withTombstones = await service.readHistory(mcpOwnerA, {
      memberId: MEMBER_A_CODE,
      includeDeleted: true,
      limit: 10,
    });
    expect(withTombstones.items).toHaveLength(3);
    expect(
      withTombstones.items.find((i) => i.externalKey === "day-2026-01-10")
        ?.tombstoneReason,
    ).toBe("Removed duplicate export day");

    // Explicit allowRestore: true resurrects the tombstoned identity cleanly
    const restored = await service.upsertHistoryBatch(mcpOwnerA, {
      ...batchInput,
      batchKey: "hist-batch-004-restore",
      dryRun: false,
      allowRestore: true,
      records: [batchInput.records[0]!],
    });
    expect(restored.counts.updated).toBe(1);
    expect(restored.counts.skippedTombstoned).toBe(0);
  });
});

describe("coaching incremental replay", () => {
  /** Synthetic Diary whose per-day version stands in for the evidence stamp. */
  function makeReplayFixture(options: { from: string; to: string }) {
    const store = makeInMemoryCoachingRepo();
    const versions = new Map<string, number>();
    const kcalByDate = new Map<string, number>();
    const kcalEstimates = new Map<string, MeasureEstimate>();
    const staleRecipeDays = new Set<string>();
    const weights = new Map<string, number>();
    /** Days with one more eaten food whose amount has no calorie conversion. */
    const unmeasured = new Set<string>();
    const hydrations: Array<{ from: string; to: string }> = [];
    const dates = enumeratePlainDates(options.from, options.to);
    dates.forEach((date, i) => {
      versions.set(date, 1);
      kcalByDate.set(date, 2100 + ((i * 53) % 300));
      if (i % 2 === 0) weights.set(date, 82 - i * 0.02);
    });
    const service = createCoachingService({
      repo: store.repo,
      isHealthConnected: async () => true,
      now: () => new Date("2026-06-01T18:00:00Z"),
      requireHealthAccess: async () => {},
      getHealthWeights: async (_memberId, from, to) =>
        new Map([...weights].filter(([d]) => d >= from && d <= to)),
      getNutritionRange: async (from, to) => {
        hydrations.push({ from, to });
        const out = new Map<string, MealNutritionRangeOut>();
        for (const date of enumeratePlainDates(from, to)) {
          const kcal = kcalByDate.get(date);
          if (kcal == null) continue;
          const day = makeNutritionDay(MEMBER_A_CODE, "Alex", date, kcal, [
            { name: "Oats", state: "logged" },
            { name: "Soup", state: "logged" },
            { name: "Rice bowl", state: "logged" },
          ]);
          const kcalEstimate = kcalEstimates.get(date);
          if (kcalEstimate) {
            const [person] = day.people;
            person!.totals = withMacros({
              cost: person!.totals.cost,
              nutrition: { ...person!.totals.nutrition, kcal: kcalEstimate },
            });
          }
          if (staleRecipeDays.has(date)) day.people[0]!.totals.stale = true;
          if (unmeasured.has(date)) {
            const [person] = day.people;
            const unknown = withMacros({
              cost: { status: "unavailable", reason: "no_data" },
              nutrition: buildNutrition(() => ({
                status: "unavailable",
                reason: "no_data",
              })),
            });
            person!.foods.push({ ...person!.foods[0]!, totals: unknown });
            // The same roll-up the nutrition read uses.
            person!.totals = aggregateTotals([person!.totals, unknown]);
          }
          out.set(date, day);
        }
        return out;
      },
      getDiaryDayStamps: async (_memberId, from, to) =>
        new Map(
          [...versions]
            .filter(([d]) => d >= from && d <= to)
            .map(([d, v]) => [
              d,
              {
                stamp: `v${v}`,
                cacheable: !staleRecipeDays.has(d),
              },
            ]),
        ),
      getEvidenceStart: async () => {
        const all = [...versions.keys(), ...weights.keys()].sort();
        return all[0] ?? null;
      },
    });
    const owner = buildActorContext(USER_A_ID, "web");
    const hydratedDays = () =>
      hydrations.reduce(
        (sum, run) => sum + enumeratePlainDates(run.from, run.to).length,
        0,
      );
    return {
      store,
      service,
      owner,
      versions,
      kcalByDate,
      kcalEstimates,
      staleRecipeDays,
      weights,
      unmeasured,
      hydrations,
      hydratedDays,
    };
  }

  it("does not feed chart padding into the first sparse week", async () => {
    const fx = makeReplayFixture({ from: "2026-05-24", to: "2026-05-31" });
    for (const date of ["2026-05-25", "2026-05-27", "2026-05-29"]) {
      fx.versions.delete(date);
      fx.kcalByDate.delete(date);
    }
    const read = (rangeDays: number) =>
      fx.service.getOverview(fx.owner, { asOfDate: "2026-05-31", rangeDays });
    const week = await read(7);
    const month = await read(30);
    expect(month.series).toHaveLength(30);
    expect(month.series.slice(-7)).toEqual(week.series);
  });

  it("reports the same estimate and explanation whatever range is charted", async () => {
    // Food logging stops in March, so the last update predates a 14-day chart by 45+ days.
    const fx = makeReplayFixture({ from: "2026-01-01", to: "2026-06-01" });
    for (const date of enumeratePlainDates("2026-03-31", "2026-06-01")) {
      fx.versions.delete(date);
      fx.kcalByDate.delete(date);
    }
    const read = async (rangeDays: number) => {
      const overview = await fx.service.getOverview(fx.owner, { rangeDays });
      expect(coachingOverviewOutSchema.parse(overview).series).toHaveLength(
        rangeDays,
      );
      const { series: _series, ...rest } = overview;
      return rest;
    };
    const month = await read(30);
    expect(month.expenditureStatus).toBe("held");
    expect(month.lastExpenditureUpdateDate! <= "2026-04-04").toBe(true);
    expect(month.latestUpdateBreakdown?.date).toBe(
      month.lastExpenditureUpdateDate,
    );
    expect(month.coverageSummary).toMatchObject({
      asOfClosedDate: "2026-05-31",
      validIntakeDays: 0,
    });
    expect(month.resumeCriteria[0]).toMatchObject({
      code: "valid_intake_days",
      satisfied: false,
      current: 0,
      required: 8,
    });
    for (const rangeDays of [7, 14, 180]) {
      expect(await read(rangeDays)).toEqual(month);
    }

    const summary = await fx.service.readSummary(fx.owner, {
      memberId: MEMBER_A_CODE,
      from: "2026-05-25",
      includeBenchmarks: false,
    });
    expect(readCoachingSummaryOutSchema.parse(summary)).toMatchObject({
      expenditureStatus: month.expenditureStatus,
      lastExpenditureUpdateDate: month.lastExpenditureUpdateDate,
      resumeCriteria: month.resumeCriteria,
    });
  });

  it("keeps a member without evidence on one answer for every range", async () => {
    const fx = makeReplayFixture({ from: "2026-06-01", to: "2026-05-31" });
    const read = async (rangeDays: number) => {
      const { series: _series, ...rest } = await fx.service.getOverview(
        fx.owner,
        { rangeDays },
      );
      return rest;
    };
    const week = await read(7);
    expect(week.expenditureStatus).toBe("none");
    expect(week.resumeCriteria.length).toBeGreaterThan(0);
    expect(await read(365)).toEqual(week);
  });

  it("leaves a stored v2 check-in untouched after a v3 recompute", async () => {
    const fx = makeReplayFixture({ from: "2026-04-01", to: "2026-06-01" });
    await fx.service.saveProgram(fx.owner, {
      effectiveFrom: "2026-04-01",
      ...MAINTAIN_PROGRAM,
    });
    await fx.service.decideCheckIn(fx.owner, {
      checkInDate: "2026-05-25",
      decision: "accept",
    });
    const row = fx.store.checkIns[0]!;
    row.algorithmVersion = "cubby-adaptive-v2";
    row.proposal = {
      ...row.proposal,
      algorithmVersion: "cubby-adaptive-v2",
      expenditureKcal: 2222.2,
    };
    const stored = structuredClone(row);

    await fx.service.recompute(fx.owner, { from: "2026-04-01" });

    expect(fx.store.checkIns).toEqual([stored]);
    const { items } = await fx.service.listCheckIns(fx.owner, { limit: 5 });
    expect(coachingCheckInOutSchema.parse(items[0]).proposal).toEqual(
      stored.proposal,
    );
    const preview = await fx.service.previewCheckIn(fx.owner, {
      checkInDate: "2026-05-25",
    });
    expect(preview.existingDecision?.algorithmVersion).toBe(
      "cubby-adaptive-v2",
    );
    expect(preview.liveProposal.algorithmVersion).toBe(
      COACHING_ALGORITHM_VERSION,
    );
  });

  it("recomputes only the requested slice after warming the cache", async () => {
    const fx = makeReplayFixture({ from: "2026-05-01", to: "2026-05-31" });
    await fx.service.getOverview(fx.owner, {
      asOfDate: "2026-05-31",
      rangeDays: 30,
    });
    expect(fx.store.dailyStateWrites).toEqual(
      enumeratePlainDates("2026-05-01", "2026-05-31"),
    );
    fx.hydrations.length = 0;
    fx.store.dailyStateWrites.length = 0;
    const range = { from: "2026-05-10", to: "2026-05-12" };
    expect((await fx.service.recompute(fx.owner, range)).recomputedDays).toBe(
      3,
    );
    expect(fx.hydrations).toEqual([range]);
    expect(fx.store.dailyStateWrites).toEqual([]);
  });

  it("returns the same state for a day whatever chart range asked for it", async () => {
    const fx = makeReplayFixture({ from: "2026-01-01", to: "2026-05-31" });
    const asOfDate = "2026-05-31";
    const byRange = new Map<number, Map<string, CoachingDailyStateOut>>();
    for (const rangeDays of [7, 30, 90, 365]) {
      const overview = await fx.service.getOverview(fx.owner, {
        asOfDate,
        rangeDays,
      });
      byRange.set(rangeDays, new Map(overview.series.map((s) => [s.date, s])));
    }
    const week = byRange.get(7)!;
    expect(week.size).toBe(7);
    for (const [date, state] of week) {
      for (const rangeDays of [30, 90, 365]) {
        expect(byRange.get(rangeDays)!.get(date)).toEqual(state);
      }
    }
    const reviews = await fx.service.listDayReviews(fx.owner, {
      from: "2026-05-25",
      to: "2026-05-31",
    });
    expect(reviews.days.map((day) => day.date).sort()).toEqual(
      enumeratePlainDates("2026-05-25", "2026-05-31"),
    );
    for (const day of reviews.days) {
      expect(day.intakeKcal).toBe(week.get(day.date)!.intakeKcal);
    }
  });

  it("hydrates only changed Diary days and reflects edits and deletions", async () => {
    const fx = makeReplayFixture({ from: "2026-02-01", to: "2026-05-31" });
    const read = () =>
      fx.service.getOverview(fx.owner, {
        asOfDate: "2026-05-31",
        rangeDays: 30,
      });

    await read();
    const coldDays = fx.hydratedDays();
    expect(coldDays).toBe(
      enumeratePlainDates("2026-02-01", "2026-05-31").length,
    );
    expect(fx.store.diaryCache.size).toBe(coldDays);

    fx.hydrations.length = 0;
    await read();
    expect(fx.hydrations).toEqual([]);

    // Edit one day: only that day is read again.
    fx.kcalByDate.set("2026-05-20", 900);
    fx.versions.set("2026-05-20", 2);
    const edited = await read();
    expect(fx.hydrations).toEqual([{ from: "2026-05-20", to: "2026-05-20" }]);
    const editedDay = edited.series.find((s) => s.date === "2026-05-20")!;
    expect(editedDay.intakeKcal).toBe(900);
    expect(editedDay.dayCompleteness).toBe("uncertain");

    // Delete a day's foods: no hydration, the cached day is dropped.
    fx.hydrations.length = 0;
    fx.versions.delete("2026-05-21");
    fx.kcalByDate.delete("2026-05-21");
    const deleted = await read();
    expect(fx.hydrations).toEqual([]);
    expect(fx.store.diaryCache.has(`${MEMBER_A_ID}|2026-05-21`)).toBe(false);
    const deletedDay = deleted.series.find((s) => s.date === "2026-05-21")!;
    expect(deletedDay.intakeKcal).toBeNull();
    expect(deletedDay.dayCompleteness).toBe("untracked");

    // The first cached date falls outside the new evidence range after deletion.
    fx.versions.delete("2026-02-01");
    fx.kcalByDate.delete("2026-02-01");
    fx.weights.delete("2026-02-01");
    const beforeReweigh = await read();
    expect(fx.store.diaryCache.has(`${MEMBER_A_ID}|2026-02-01`)).toBe(false);

    // Health changes need no Diary work but still move later estimates.
    fx.hydrations.length = 0;
    fx.weights.set("2026-05-28", 70);
    const reweighed = await read();
    expect(fx.hydrations).toEqual([]);
    const before = beforeReweigh.series.find((s) => s.date === "2026-05-29")!;
    const after = reweighed.series.find((s) => s.date === "2026-05-29")!;
    expect(after.trendWeightKg).not.toBe(before.trendWeightKg);
  });

  it("retains a warm trend during linked refresh and matches full replay after correction and undo", async () => {
    const fx = makeReplayFixture({ from: "2026-02-01", to: "2026-05-31" });
    const read = () =>
      fx.service.getOverview(fx.owner, {
        asOfDate: "2026-05-31",
        rangeDays: 30,
      });
    const before = await read();
    const oldDate = "2026-02-01";
    const originalKcal = fx.kcalByDate.get(oldDate)!;
    fx.hydrations.length = 0;

    fx.staleRecipeDays.add(oldDate);
    fx.versions.set(oldDate, 2);
    const held = await read();
    expect(held.nutritionStale).toBe(true);
    expect(held.series).toEqual(before.series);
    expect(fx.hydrations).toEqual([{ from: oldDate, to: oldDate }]);

    const editedDate = "2026-05-20";
    const editedDateKcal = fx.kcalByDate.get(editedDate)!;
    fx.hydrations.length = 0;
    fx.versions.set(editedDate, 2);
    fx.kcalByDate.set(editedDate, 900);
    const edited = await read();
    expect(edited.nutritionStale).toBe(true);
    expect(
      edited.series.find((day) => day.date === editedDate)?.intakeKcal,
    ).toBe(900);
    expect(fx.hydrations).toEqual([
      { from: oldDate, to: oldDate },
      { from: editedDate, to: editedDate },
    ]);

    fx.hydrations.length = 0;
    fx.staleRecipeDays.clear();
    fx.versions.set(oldDate, 3);
    fx.kcalByDate.set(oldDate, 900);
    const corrected = await read();
    expect(corrected.nutritionStale).toBeUndefined();
    expect(fx.hydrations).toEqual([{ from: oldDate, to: oldDate }]);
    fx.store.diaryCache.clear();
    expect(await read()).toEqual(corrected);

    fx.versions.set(oldDate, 4);
    fx.versions.set(editedDate, 3);
    fx.kcalByDate.set(oldDate, originalKcal);
    fx.kcalByDate.set(editedDate, editedDateKcal);
    fx.hydrations.length = 0;
    expect(await read()).toEqual(before);
    expect(fx.hydrations).toEqual([
      { from: oldDate, to: oldDate },
      { from: editedDate, to: editedDate },
    ]);
  });

  it("rebuilds cached days on an explicit recompute and writes only changed states", async () => {
    const fx = makeReplayFixture({ from: "2026-04-01", to: "2026-05-31" });
    await fx.service.saveProgram(fx.owner, {
      effectiveFrom: "2026-04-01",
      ...MAINTAIN_PROGRAM,
    });
    const firstWrites = fx.store.dailyStateWrites.length;
    expect(firstWrites).toBeGreaterThan(0);

    fx.store.dailyStateWrites.length = 0;
    fx.hydrations.length = 0;
    const receipt = await fx.service.recompute(fx.owner, {
      from: "2026-05-01",
    });
    // 2026-05-01 through today (2026-06-01).
    expect(receipt.recomputedDays).toBe(32);
    // The cache is bypassed from `from`, but nothing changed so no rows move.
    expect(fx.hydratedDays()).toBe(31);
    expect(fx.store.dailyStateWrites).toEqual([]);

    // A review moves that day and the later estimates only.
    await fx.service.saveDayReview(fx.owner, {
      date: "2026-05-10",
      completeness: "fasting",
    });
    expect(fx.store.dailyStateWrites.length).toBeGreaterThan(0);
    expect(
      fx.store.dailyStateWrites.every((date) => date >= "2026-05-10"),
    ).toBe(true);
  });

  it("never counts a day complete when an eaten food has no calories", async () => {
    const fx = makeReplayFixture({ from: "2026-05-01", to: "2026-05-31" });
    fx.unmeasured.add("2026-05-20");
    const overview = await fx.service.getOverview(fx.owner, {
      asOfDate: "2026-05-31",
      rangeDays: 30,
    });
    const state = (date: string) =>
      overview.series.find((day) => day.date === date);
    expect(state("2026-05-19")).toMatchObject({ dayCompleteness: "complete" });
    expect(state("2026-05-20")).toMatchObject({
      dayCompleteness: "partial",
      intakeKcal: null,
    });
  });

  it("uses a covered formulation mean and skips unsupported diary figures", async () => {
    const fx = makeReplayFixture({ from: "2026-05-26", to: "2026-05-31" });
    const ranged = {
      status: "complete",
      lower: 1800,
      upper: 2400,
      coverage: { covered: 1, total: 1 },
    } as const;
    fx.kcalEstimates.set("2026-05-26", ranged);
    fx.kcalEstimates.set("2026-05-27", {
      ...ranged,
      coverage: {
        ...ranged.coverage,
        alternativesCovered: 3,
        alternativesTotal: 3,
        mean: 1900,
      },
    });
    fx.kcalEstimates.set("2026-05-28", {
      ...ranged,
      upper: null,
      coverage: {
        ...ranged.coverage,
        alternativesCovered: 1,
        alternativesTotal: 3,
        mean: 1800,
      },
    });
    const proxy = {
      ...ranged.coverage,
      alternativesCovered: 1,
      alternativesTotal: 3,
    };
    fx.kcalEstimates.set("2026-05-29", { ...ranged, coverage: proxy });
    fx.kcalEstimates.set("2026-05-30", {
      ...ranged,
      coverage: { ...proxy, alternativesCovered: 0, mean: 2000 },
    });
    fx.kcalEstimates.set("2026-05-31", {
      ...ranged,
      coverage: { ...proxy, mean: 2000 },
    });
    const overview = await fx.service.getOverview(fx.owner, {
      asOfDate: "2026-05-31",
      rangeDays: 7,
    });
    const intake = (date: string) =>
      overview.series.find((day) => day.date === date)?.intakeKcal;
    expect(intake("2026-05-26")).toBeNull();
    expect(intake("2026-05-27")).toBe(1900);
    expect(intake("2026-05-28")).toBe(1800);
    expect(
      overview.series.find((day) => day.date === "2026-05-28")?.hasEstimates,
    ).toBe(true);
    expect(intake("2026-05-29")).toBeNull();
    expect(intake("2026-05-30")).toBeNull();
    expect(intake("2026-05-31")).toBe(2000);
  });

  it("rejects a pathological replay span before hydrating Diary evidence", async () => {
    const fx = makeReplayFixture({ from: "1900-01-01", to: "1900-01-01" });
    await expect(
      fx.service.getOverview(fx.owner, {
        asOfDate: "2026-05-31",
        rangeDays: 7,
      }),
    ).rejects.toThrow(/spans more than 50 years/);
    expect(fx.hydrations).toEqual([]);
  });

  it("serves a multi-year overview from the cache without hydrating", async () => {
    const fx = makeReplayFixture({ from: "2024-01-01", to: "2026-05-31" });
    await fx.service.getOverview(fx.owner, {
      asOfDate: "2026-05-31",
      rangeDays: 365,
    });
    fx.hydrations.length = 0;
    const started = performance.now();
    for (const rangeDays of [7, 30, 90]) {
      await fx.service.getOverview(fx.owner, {
        asOfDate: "2026-05-31",
        rangeDays,
      });
    }
    const elapsed = performance.now() - started;
    expect(fx.hydrations).toEqual([]);
    // Three warm multi-year replays; generous ceiling for CI.
    expect(elapsed).toBeLessThan(3000);
  });
});
