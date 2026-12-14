import {
  COACHING_ALGORITHM_VERSION,
  COACHING_DISCLAIMER,
  COACHING_MIN_CALORIE_FLOOR_KCAL,
  coachingHistoryRecordKindSchema,
  type ClearCoachingDayReviewInput,
  type ClearCoachingDayReviewOut,
  type CoachingCheckInOut,
  type CoachingCheckInPreviewOut,
  type CoachingDailyStateOut,
  type CoachingDayReviewOut,
  type CoachingHistoryBatchCounts,
  type CoachingHistoryBatchReceiptOut,
  type CoachingHistoryRecordKind,
  type CoachingHistoryRecordOut,
  type CoachingOverviewOut,
  type CoachingProgramOut,
  type DecideCoachingCheckInInput,
  type DeleteCoachingHistoryBatchInput,
  type GetCoachingOverviewInput,
  type GetCoachingProgramInput,
  type GetCoachingProgramOut,
  type ListCoachingCheckInsInput,
  type ListCoachingCheckInsOut,
  type ListCoachingDayReviewsInput,
  type ListCoachingDayReviewsOut,
  type PreviewCoachingCheckInInput,
  type ReadCoachingHistoryInput,
  type ReadCoachingHistoryOut,
  type ReadCoachingSummaryInput,
  type ReadCoachingSummaryOut,
  type RecomputeCoachingInput,
  type RecomputeCoachingOut,
  type SaveCoachingDayReviewInput,
  type SaveCoachingDayReviewOut,
  type SaveCoachingProgramInput,
  type SaveCoachingProgramOut,
  type UpsertCoachingHistoryBatchInput,
} from "@cubby/schemas/coaching";
import type { ActorContext } from "@cubby/schemas/context";
import type {
  LedgerPartyId,
  LedgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import type { mealNutritionOut } from "@cubby/schemas/meal";
import type { MeasureEstimate } from "@cubby/schemas/nutrition";
import { z } from "zod";

import {
  buildCheckInProposal,
  buildWeeklyMacroTargets,
  computeCoachingSeries,
  DEFAULT_SOURCE_PRECEDENCE,
  mostRecentCheckInDate,
  plainDateDayOfWeek,
  selectProgramForDate,
  type CoachingProgramConfig,
  type ComputedDayState,
  type DiaryDayInput,
  type HistoricalRecordInput,
} from "~/lib/coaching-algorithm";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import {
  createPostgresCoachingRepository,
  type CoachingCheckInRow,
  type CoachingDayReviewRow,
  type CoachingHistoryRecordRow,
  type CoachingProgramRow,
  type CoachingRepository,
  type HistoryRecordIdentity,
  type ResolvedCoachingMember,
  type UpsertHistoryRowInput,
} from "~/server/domains/coaching/repo/coaching";
import {
  getHealthWeights,
  requireHealthAccess,
} from "~/server/domains/health/repo/archive";
import { getNutritionRange } from "~/server/domains/meal/service/meal-nutrition.service";
import type { UsdaFoodBatchPort } from "~/server/domains/usda-food/repo/usda-helpers";
import { createAppError } from "~/server/errors/app-error";

export type MealNutritionRangeOut = z.output<typeof mealNutritionOut>;

export interface CoachingServiceDeps {
  repo: CoachingRepository;
  getHealthWeights: (
    memberId: LedgerPartyId,
    from: string,
    to: string,
  ) => Promise<Map<string, number>>;
  requireHealthAccess: (
    actor: ActorContext,
    memberId: LedgerPartyId,
    scope: "read" | "history",
  ) => Promise<void>;
  getNutritionRange: (
    from: string,
    to: string,
  ) => Promise<Map<string, MealNutritionRangeOut>>;
  now?: () => Date;
}

const historyCursorSchema = z.object({
  date: z.string(),
  recordKind: coachingHistoryRecordKindSchema,
  source: z.string(),
  externalKey: z.string(),
});

function encodeHistoryCursor(row: {
  date: string;
  recordKind: CoachingHistoryRecordKind;
  source: string;
  externalKey: string;
}): string {
  const json = JSON.stringify({
    date: row.date,
    recordKind: row.recordKind,
    source: row.source,
    externalKey: row.externalKey,
  });
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeHistoryCursor(
  cursor: string,
): z.output<typeof historyCursorSchema> {
  try {
    const padded = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const padLength = (4 - (padded.length % 4)) % 4;
    const binary = atob(padded + "=".repeat(padLength));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const json = new TextDecoder().decode(bytes);
    const parsed = historyCursorSchema.safeParse(JSON.parse(json));
    if (!parsed.success) {
      throw createAppError("INVALID_LIST_INPUT", "Invalid history cursor.");
    }
    return parsed.data;
  } catch (error) {
    if (error instanceof Error && error.name === "AppError") throw error;
    throw createAppError("INVALID_LIST_INPUT", "Invalid history cursor.");
  }
}

/** Canonical JSON with deterministically sorted object keys for replay hashing. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(",")}}`;
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function extractEstimateValue(estimate: MeasureEstimate): number | null {
  if (estimate.status === "complete" || estimate.status === "partial") {
    return estimate.upper != null
      ? (estimate.lower + estimate.upper) / 2
      : estimate.lower;
  }
  return null;
}

function extractDiaryByDate(
  nutritionByDate: ReadonlyMap<string, MealNutritionRangeOut>,
  memberShortcode: LedgerPartyShortcode,
): Map<string, DiaryDayInput> {
  const out = new Map<string, DiaryDayInput>();
  for (const [date, summary] of nutritionByDate.entries()) {
    const person = summary.people.find((p) => p.eater.id === memberShortcode);
    if (!person) continue;

    let eatenFoodCount = 0;
    let plannedFoodCount = 0;
    let skippedFoodCount = 0;
    let eatenHasEstimates = person.hasEstimates;

    for (const food of person.foods) {
      const state = food.intakeState;
      if (state === "logged" || state === "assumed_eaten") {
        eatenFoodCount++;
        if (food.isEstimate) eatenHasEstimates = true;
      } else if (state === "planned") {
        plannedFoodCount++;
      } else if (state === "skipped") {
        skippedFoodCount++;
      }
    }

    const kcalEst = person.totals.nutrition.kcal;
    const kcalStatus = eatenFoodCount === 0 ? "empty" : kcalEst.status;

    out.set(date, {
      date,
      kcal: eatenFoodCount === 0 ? null : extractEstimateValue(kcalEst),
      kcalStatus,
      proteinG:
        eatenFoodCount === 0
          ? null
          : extractEstimateValue(person.totals.nutrition.protein),
      carbsG:
        eatenFoodCount === 0
          ? null
          : extractEstimateValue(person.totals.nutrition.carbs),
      fatG:
        eatenFoodCount === 0
          ? null
          : extractEstimateValue(person.totals.nutrition.fat),
      fiberG:
        eatenFoodCount === 0
          ? null
          : extractEstimateValue(person.totals.nutrition.fiber),
      eatenFoodCount,
      plannedFoodCount,
      skippedFoodCount,
      hasEstimates: eatenHasEstimates,
    });
  }
  return out;
}

function toProgramConfig(row: CoachingProgramRow): CoachingProgramConfig {
  return {
    effectiveFrom: row.effectiveFrom,
    effectiveTo: row.effectiveTo,
    goalKind: row.goalKind,
    targetWeightKg: row.targetWeightKg,
    weeklyRatePct: row.weeklyRatePct,
    initialExpenditureKcal: row.initialExpenditureKcal,
    calorieFloorKcal: row.calorieFloorKcal,
    proteinTargetMode: row.proteinTargetMode,
    proteinTargetValue: row.proteinTargetValue,
    fatSharePct: row.fatSharePct,
    dayDistribution: row.dayDistribution,
    checkInWeekday: row.checkInWeekday,
    coachingMode: row.coachingMode,
    cutoverDate: row.cutoverDate,
    sourcePrecedence: row.sourcePrecedence ?? DEFAULT_SOURCE_PRECEDENCE,
    activeTargetKcal: row.activeTargetKcal,
  };
}

function toProgramOut(
  memberShortcode: LedgerPartyShortcode,
  row: CoachingProgramRow,
): CoachingProgramOut {
  return {
    memberId: memberShortcode,
    effectiveFrom: row.effectiveFrom,
    effectiveTo: row.effectiveTo,
    goalKind: row.goalKind,
    targetWeightKg: row.targetWeightKg,
    weeklyRatePct: row.weeklyRatePct,
    initialExpenditureKcal: row.initialExpenditureKcal,
    calorieFloorKcal: row.calorieFloorKcal,
    proteinTargetMode: row.proteinTargetMode,
    proteinTargetValue: row.proteinTargetValue,
    fatSharePct: row.fatSharePct,
    dayDistribution: row.dayDistribution,
    checkInWeekday: row.checkInWeekday,
    coachingMode: row.coachingMode,
    cutoverDate: row.cutoverDate,
    sourcePrecedence: row.sourcePrecedence ?? DEFAULT_SOURCE_PRECEDENCE,
    activeTargetKcal: row.activeTargetKcal,
    activeMacroTargets: row.activeMacroTargets ?? null,
    notes: row.notes,
    updatedAt: row.updatedAt,
  };
}

function toDayReviewOut(
  memberShortcode: LedgerPartyShortcode,
  row: CoachingDayReviewRow,
): CoachingDayReviewOut {
  return {
    memberId: memberShortcode,
    date: row.date,
    completeness: row.completeness,
    note: row.note,
    reviewedAt: row.reviewedAt,
  };
}

function toCheckInOut(
  memberShortcode: LedgerPartyShortcode,
  row: CoachingCheckInRow,
): CoachingCheckInOut {
  return {
    memberId: memberShortcode,
    checkInDate: row.checkInDate,
    windowFrom: row.windowFrom,
    windowTo: row.windowTo,
    algorithmVersion: row.algorithmVersion,
    status: row.status,
    proposal: row.proposal,
    acceptedTargetKcal: row.acceptedTargetKcal,
    acceptedMacroTargets: row.acceptedMacroTargets ?? null,
    editedReason: row.editedReason,
    decidedAt: row.decidedAt ?? null,
  };
}

function toDailyStateOut(
  state: ComputedDayState,
  includeBenchmarks: boolean,
): CoachingDailyStateOut {
  return {
    date: state.date,
    algorithmVersion: state.algorithmVersion,
    scaleWeightKg: state.scaleWeightKg,
    weightSource: state.weightSource,
    trendWeightKg: state.trendWeightKg,
    weightVelocityKgPerWeek: state.weightVelocityKgPerWeek,
    intakeKcal: state.intakeKcal,
    intakeProteinG: state.intakeProteinG,
    intakeCarbsG: state.intakeCarbsG,
    intakeFatG: state.intakeFatG,
    intakeFiberG: state.intakeFiberG,
    intakeSource: state.intakeSource,
    dayCompleteness: state.dayCompleteness,
    completenessSource: state.completenessSource,
    hasEstimates: state.hasEstimates,
    expenditureKcal: state.expenditureKcal,
    expenditureUncertaintyKcal: state.expenditureUncertaintyKcal,
    isHeld: state.isHeld,
    holdReason: state.holdReason,
    confidence: state.confidence,
    benchmarks: includeBenchmarks ? state.benchmarks : null,
  };
}

function toHistoryRecordOut(
  memberShortcode: LedgerPartyShortcode,
  row: CoachingHistoryRecordRow,
): CoachingHistoryRecordOut {
  return {
    memberId: memberShortcode,
    recordKind: row.recordKind,
    date: row.date,
    source: row.source,
    externalKey: row.externalKey,
    sourcePrecedenceRank: row.sourcePrecedenceRank,
    revision: row.revision,
    provenanceNote: row.provenanceNote,
    payload: row.payload,
    deletedAt: row.deletedAt ?? null,
    tombstoneReason: row.tombstoneReason,
    updatedAt: row.updatedAt,
  };
}

function assertInteractiveOwner(
  actor: ActorContext,
  member: ResolvedCoachingMember,
): void {
  if (actor.channel === "mcp") {
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "Coaching profile changes require an interactive member session.",
    );
  }
  if (!member.isOwner) {
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "Only the member who owns this coaching profile can modify it.",
    );
  }
}

export function createCoachingService(deps: CoachingServiceDeps) {
  const getNow = () => deps.now?.() ?? new Date();
  const getToday = () => householdLocalDate(getNow());

  /**
   * Compute strictly causal series up to `toDate` with full warmup from the
   * member's earliest evidence so incremental recomputes match full replays.
   */
  // Keep program baselines immutable. Each accepted target applies from the
  // check-in date until the next decision or the next version of that program.
  async function targetTimeline(
    memberId: LedgerPartyId,
    programs: readonly CoachingProgramRow[],
  ) {
    const decisions = await deps.repo.listCheckIns(memberId);
    return programs.flatMap((program) => {
      const periods: CoachingProgramRow[] = [];
      let end = program.effectiveTo;
      for (const decision of decisions) {
        if (
          decision.programId !== program.id ||
          decision.checkInDate < program.effectiveFrom ||
          (end != null && decision.checkInDate > end) ||
          decision.acceptedTargetKcal == null ||
          !decision.acceptedMacroTargets ||
          decision.status === "skipped" ||
          decision.status === "proposed"
        )
          continue;
        periods.push({
          ...program,
          effectiveFrom: decision.checkInDate,
          effectiveTo: end,
          activeTargetKcal: decision.acceptedTargetKcal,
          activeMacroTargets: decision.acceptedMacroTargets,
        });
        end = shiftPlainDate(decision.checkInDate, -1);
      }
      if (!end || end >= program.effectiveFrom)
        periods.push({ ...program, effectiveTo: end });
      return periods;
    });
  }

  async function computeCausalRange(params: {
    member: ResolvedCoachingMember;
    requestedFrom: string;
    toDate: string;
    persistFrom?: string;
    programs?: readonly CoachingProgramRow[];
  }): Promise<{
    allStates: ComputedDayState[];
    requestedStates: ComputedDayState[];
    programs: readonly CoachingProgramRow[];
    reviewsByDate: Map<string, CoachingDayReviewRow>;
  }> {
    const programs = await targetTimeline(
      params.member.id,
      params.programs ?? (await deps.repo.listPrograms(params.member.id)),
    );
    const historySummary = await deps.repo.getHistorySummary(params.member.id);

    const earliestProgramDate = programs.reduce<string | null>(
      (min, p) =>
        min == null || p.effectiveFrom < min ? p.effectiveFrom : min,
      null,
    );
    const warmupFallback = shiftPlainDate(params.requestedFrom, -60);
    let computeFrom = warmupFallback;
    if (
      historySummary.earliestDate != null &&
      historySummary.earliestDate < computeFrom
    ) {
      computeFrom = historySummary.earliestDate;
    }
    if (earliestProgramDate != null && earliestProgramDate < computeFrom) {
      computeFrom = earliestProgramDate;
    }
    if (computeFrom > params.toDate) {
      computeFrom = params.toDate;
    }

    const [healthWeightsByDate, nutritionRange, historicalRows, reviewRows] =
      await Promise.all([
        deps.getHealthWeights(params.member.id, computeFrom, params.toDate),
        deps.getNutritionRange(computeFrom, params.toDate),
        deps.repo.listLiveHistoryForRange(
          params.member.id,
          computeFrom,
          params.toDate,
        ),
        deps.repo.listDayReviews(params.member.id, computeFrom, params.toDate),
      ]);

    const diaryByDate = extractDiaryByDate(
      nutritionRange,
      params.member.shortcode,
    );
    const reviewsByDate = new Map(reviewRows.map((r) => [r.date, r]));
    const historicalInputs: HistoricalRecordInput[] = historicalRows.map(
      (r) => ({
        recordKind: r.recordKind,
        date: r.date,
        source: r.source,
        externalKey: r.externalKey,
        sourcePrecedenceRank: r.sourcePrecedenceRank,
        payload: r.payload,
      }),
    );

    const allStates = computeCoachingSeries({
      from: computeFrom,
      to: params.toDate,
      asOfToday: getToday(),
      programs: programs.map(toProgramConfig),
      healthWeightsByDate,
      diaryByDate,
      historicalRecords: historicalInputs,
      dayReviewsByDate: new Map(
        reviewRows.map((r) => [
          r.date,
          { date: r.date, completeness: r.completeness, note: r.note },
        ]),
      ),
    });

    if (params.persistFrom != null) {
      const toPersist = allStates.filter((s) => s.date >= params.persistFrom!);
      await deps.repo.upsertDailyStates(params.member.id, toPersist);
    }

    const requestedStates = allStates.filter(
      (s) => s.date >= params.requestedFrom && s.date <= params.toDate,
    );

    return { allStates, requestedStates, programs, reviewsByDate };
  }

  function findPreviousTargetKcal(
    programRow: CoachingProgramRow,
    checkIns: readonly CoachingCheckInRow[],
    beforeCheckInDate: string,
  ): number | null {
    for (const c of checkIns) {
      if (
        c.programId === programRow.id &&
        c.checkInDate >= programRow.effectiveFrom &&
        c.checkInDate < beforeCheckInDate &&
        c.acceptedTargetKcal != null &&
        (c.status === "accepted" ||
          c.status === "edited" ||
          c.status === "held")
      ) {
        return c.acceptedTargetKcal;
      }
    }
    return programRow.activeTargetKcal;
  }

  return {
    async getOverview(
      actor: ActorContext,
      input: GetCoachingOverviewInput,
    ): Promise<CoachingOverviewOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      await deps.requireHealthAccess(actor, member.id, "read");

      const asOfDate = input.asOfDate ?? getToday();
      const from = shiftPlainDate(asOfDate, -(input.rangeDays - 1));

      const [computed, recentCheckIns, historySummary] = await Promise.all([
        computeCausalRange({
          member,
          requestedFrom: from,
          toDate: asOfDate,
        }),
        deps.repo.listCheckIns(member.id, 12),
        deps.repo.getHistorySummary(member.id),
      ]);

      const activeProgramRow =
        computed.programs.find(
          (p) =>
            p.effectiveFrom <= asOfDate &&
            (p.effectiveTo == null || p.effectiveTo >= asOfDate),
        ) ?? null;

      const latestState =
        computed.requestedStates[computed.requestedStates.length - 1] ?? null;

      let pendingCheckIn = null;
      let uncertainDays = computed.requestedStates
        .filter((d) => d.date < asOfDate)
        .slice(-7)
        .filter((d) => d.needsReview)
        .map((d) => ({
          date: d.date,
          completeness: d.dayCompleteness,
          reason: d.reviewReason,
          loggedKcal: d.intakeKcal,
          eatenFoodCount: d.eatenFoodCount,
          plannedFoodCount: d.plannedFoodCount,
          skippedFoodCount: d.skippedFoodCount,
          hasEstimates: d.hasEstimates,
        }));

      if (activeProgramRow) {
        const dueDate = mostRecentCheckInDate(
          asOfDate,
          activeProgramRow.checkInWeekday,
        );
        const alreadyDecided = recentCheckIns.some(
          (c) => c.checkInDate === dueDate && c.status !== "proposed",
        );
        if (!alreadyDecided && dueDate >= activeProgramRow.effectiveFrom) {
          const proposal = buildCheckInProposal({
            checkInDate: dueDate,
            program: toProgramConfig(activeProgramRow),
            seriesUpToCheckIn: computed.allStates.filter(
              (s) => s.date <= dueDate,
            ),
            previousTargetKcal: findPreviousTargetKcal(
              activeProgramRow,
              recentCheckIns,
              dueDate,
            ),
          });
          pendingCheckIn = proposal;
          uncertainDays = proposal.uncertainDays;
        }
      }

      const todayWeekday = plainDateDayOfWeek(asOfDate);
      const todayTarget =
        activeProgramRow?.activeMacroTargets?.byDay[todayWeekday] ?? null;

      return {
        member: {
          id: member.shortcode,
          name: member.name,
          isOwner: member.isOwner,
        },
        asOfDate,
        algorithmVersion: COACHING_ALGORITHM_VERSION,
        program: activeProgramRow
          ? toProgramOut(member.shortcode, activeProgramRow)
          : null,
        todayTarget,
        latestState: latestState ? toDailyStateOut(latestState, true) : null,
        series: computed.requestedStates.map((s) => toDailyStateOut(s, true)),
        pendingCheckIn,
        recentCheckIns: recentCheckIns.map((c) =>
          toCheckInOut(member.shortcode, c),
        ),
        uncertainDays,
        historySummary,
        disclaimer: COACHING_DISCLAIMER,
      };
    },

    async getProgram(
      actor: ActorContext,
      input: GetCoachingProgramInput,
    ): Promise<GetCoachingProgramOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      await deps.requireHealthAccess(actor, member.id, "read");

      const programs = await targetTimeline(
        member.id,
        await deps.repo.listPrograms(member.id),
      );
      const today = getToday();
      const active =
        programs.find(
          (p) =>
            p.effectiveFrom <= today &&
            (p.effectiveTo == null || p.effectiveTo >= today),
        ) ?? null;

      return {
        memberId: member.shortcode,
        active: active ? toProgramOut(member.shortcode, active) : null,
        history: input.includeHistory
          ? programs.map((p) => toProgramOut(member.shortcode, p))
          : [],
      };
    },

    async saveProgram(
      actor: ActorContext,
      input: SaveCoachingProgramInput,
    ): Promise<SaveCoachingProgramOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      assertInteractiveOwner(actor, member);
      await deps.requireHealthAccess(actor, member.id, "history");

      const today = getToday();
      const effectiveFrom = input.effectiveFrom ?? today;
      const existingPrograms = await targetTimeline(
        member.id,
        await deps.repo.listPrograms(member.id),
      );
      const sameDateProgram = existingPrograms.find(
        (p) => p.effectiveFrom === effectiveFrom,
      );
      const latestPrior = existingPrograms.find(
        (p) => p.effectiveFrom < effectiveFrom,
      );

      // Compute starting target calories/macros when creating or updating manual target
      const recentWeights = await deps.getHealthWeights(
        member.id,
        shiftPlainDate(effectiveFrom, -30),
        effectiveFrom,
      );
      const sortedWeightDates = [...recentWeights.keys()].sort();
      const latestWeightKg =
        sortedWeightDates.length > 0
          ? (recentWeights.get(
              sortedWeightDates[sortedWeightDates.length - 1]!,
            ) ?? null)
          : null;

      let activeTargetKcal =
        input.manualTargetKcal ??
        sameDateProgram?.activeTargetKcal ??
        latestPrior?.activeTargetKcal ??
        null;

      if (activeTargetKcal == null) {
        const baseExp =
          input.initialExpenditureKcal ??
          (latestWeightKg != null ? latestWeightKg * 31 : null);
        if (baseExp != null) {
          const refWeight = latestWeightKg ?? input.targetWeightKg ?? 75;
          const signedRate =
            input.goalKind === "lose"
              ? -input.weeklyRatePct
              : input.goalKind === "gain"
                ? input.weeklyRatePct
                : 0;
          const rawOffset = (((refWeight * signedRate) / 100) * 7700) / 7;
          activeTargetKcal = Math.max(
            input.calorieFloorKcal,
            Math.round((baseExp + rawOffset) / 5) * 5,
          );
        }
      }

      const activeMacroTargets =
        activeTargetKcal != null
          ? buildWeeklyMacroTargets({
              averageKcal: activeTargetKcal,
              referenceWeightKg: latestWeightKg ?? input.targetWeightKg ?? 75,
              calorieFloorKcal: input.calorieFloorKcal,
              proteinTargetMode: input.proteinTargetMode,
              proteinTargetValue: input.proteinTargetValue,
              fatSharePct: input.fatSharePct,
              dayDistribution: input.dayDistribution,
            }).targets
          : null;

      const saved = await deps.repo.upsertProgram(
        {
          memberId: member.id,
          effectiveFrom,
          goalKind: input.goalKind,
          targetWeightKg: input.targetWeightKg ?? null,
          weeklyRatePct: input.weeklyRatePct,
          initialExpenditureKcal: input.initialExpenditureKcal ?? null,
          calorieFloorKcal: input.calorieFloorKcal,
          proteinTargetMode: input.proteinTargetMode,
          proteinTargetValue: input.proteinTargetValue,
          fatSharePct: input.fatSharePct,
          dayDistribution: input.dayDistribution,
          checkInWeekday: input.checkInWeekday,
          coachingMode: input.coachingMode,
          cutoverDate: input.cutoverDate ?? null,
          sourcePrecedence: input.sourcePrecedence ?? DEFAULT_SOURCE_PRECEDENCE,
          activeTargetKcal:
            activeMacroTargets?.average.kcal ?? activeTargetKcal,
          activeMacroTargets,
          notes: input.notes ?? null,
        },
        latestPrior ? shiftPlainDate(effectiveFrom, -1) : null,
      );

      // Recompute affected daily states without mutating accepted check-in decisions
      // Moving or clearing the switch can change any day with overlapping inputs.
      const earliestImport = (await deps.repo.getHistorySummary(member.id))
        .earliestDate;
      const recomputeFrom =
        effectiveFrom <= today &&
        earliestImport &&
        earliestImport < effectiveFrom
          ? earliestImport
          : effectiveFrom;
      const recomputeTo = today >= recomputeFrom ? today : recomputeFrom;
      const computed = await computeCausalRange({
        member,
        requestedFrom: recomputeFrom,
        toDate: recomputeTo,
        persistFrom: recomputeFrom,
      });

      return {
        program: toProgramOut(member.shortcode, saved),
        recomputedDays: computed.requestedStates.length,
      };
    },

    async listDayReviews(
      actor: ActorContext,
      input: ListCoachingDayReviewsInput,
    ): Promise<ListCoachingDayReviewsOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      await deps.requireHealthAccess(actor, member.id, "read");

      const computed = await computeCausalRange({
        member,
        requestedFrom: input.from,
        toDate: input.to,
      });

      return {
        memberId: member.shortcode,
        from: input.from,
        to: input.to,
        days: computed.requestedStates.map((state) => {
          const reviewRow = computed.reviewsByDate.get(state.date) ?? null;
          return {
            date: state.date,
            effectiveCompleteness: state.dayCompleteness,
            completenessSource: state.completenessSource,
            intakeKcal: state.intakeKcal,
            intakeSource: state.intakeSource,
            hasEstimates: state.hasEstimates,
            needsReview: state.needsReview,
            reviewReason: state.reviewReason,
            review: reviewRow
              ? toDayReviewOut(member.shortcode, reviewRow)
              : null,
          };
        }),
      };
    },

    async saveDayReview(
      actor: ActorContext,
      input: SaveCoachingDayReviewInput,
    ): Promise<SaveCoachingDayReviewOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      assertInteractiveOwner(actor, member);
      await deps.requireHealthAccess(actor, member.id, "history");

      const saved = await deps.repo.upsertDayReview({
        memberId: member.id,
        date: input.date,
        completeness: input.completeness,
        note: input.note ?? null,
        reviewedByUserId: actor.userId,
        reviewedAt: getNow(),
      });

      const today = getToday();
      const recomputeTo = today >= input.date ? today : input.date;
      const computed = await computeCausalRange({
        member,
        requestedFrom: input.date,
        toDate: recomputeTo,
        persistFrom: input.date,
      });

      return {
        review: toDayReviewOut(member.shortcode, saved),
        recomputedDays: computed.requestedStates.length,
      };
    },

    async clearDayReview(
      actor: ActorContext,
      input: ClearCoachingDayReviewInput,
    ): Promise<ClearCoachingDayReviewOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      assertInteractiveOwner(actor, member);
      await deps.requireHealthAccess(actor, member.id, "history");

      const cleared = await deps.repo.clearDayReview(member.id, input.date);
      let recomputedDays = 0;
      if (cleared) {
        const today = getToday();
        const recomputeTo = today >= input.date ? today : input.date;
        const computed = await computeCausalRange({
          member,
          requestedFrom: input.date,
          toDate: recomputeTo,
          persistFrom: input.date,
        });
        recomputedDays = computed.requestedStates.length;
      }

      return {
        cleared,
        date: input.date,
        recomputedDays,
      };
    },

    async previewCheckIn(
      actor: ActorContext,
      input: PreviewCoachingCheckInInput,
    ): Promise<CoachingCheckInPreviewOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      await deps.requireHealthAccess(actor, member.id, "read");

      const programs = await deps.repo.listPrograms(member.id);
      const today = getToday();
      const latestProgram = programs[0] ?? null;
      const checkInDate =
        input.checkInDate ??
        (latestProgram
          ? mostRecentCheckInDate(today, latestProgram.checkInWeekday)
          : today);

      const programForDate = selectProgramForDate(
        programs.map(toProgramConfig),
        checkInDate,
      );
      const programRowForDate =
        programs.find(
          (p) =>
            p.effectiveFrom <= checkInDate &&
            (p.effectiveTo == null || p.effectiveTo >= checkInDate),
        ) ?? null;

      if (!programForDate || !programRowForDate) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Configure a coaching program before previewing a check-in.",
        );
      }

      // Strictly causal: compute ONLY up to `checkInDate` (no lookahead!)
      const [computed, existingDecision, recentCheckIns] = await Promise.all([
        computeCausalRange({
          member,
          requestedFrom: shiftPlainDate(checkInDate, -13),
          toDate: checkInDate,
          programs,
        }),
        deps.repo.getCheckInByDate(member.id, checkInDate),
        deps.repo.listCheckIns(member.id),
      ]);

      const previousTargetKcal = findPreviousTargetKcal(
        programRowForDate,
        recentCheckIns,
        checkInDate,
      );

      const liveProposal = buildCheckInProposal({
        checkInDate,
        program: programForDate,
        seriesUpToCheckIn: computed.allStates,
        previousTargetKcal,
      });

      const recomputedDiffersFromDecision =
        existingDecision != null &&
        (existingDecision.proposal.proposedTargetKcal !==
          liveProposal.proposedTargetKcal ||
          existingDecision.proposal.isHeld !== liveProposal.isHeld ||
          Math.abs(
            (existingDecision.proposal.expenditureKcal ?? 0) -
              (liveProposal.expenditureKcal ?? 0),
          ) >= 15);

      return {
        memberId: member.shortcode,
        checkInDate,
        existingDecision: existingDecision
          ? toCheckInOut(member.shortcode, existingDecision)
          : null,
        liveProposal,
        recomputedDiffersFromDecision,
      };
    },

    async decideCheckIn(
      actor: ActorContext,
      input: DecideCoachingCheckInInput,
    ): Promise<CoachingCheckInOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      assertInteractiveOwner(actor, member);
      await deps.requireHealthAccess(actor, member.id, "history");

      if (input.checkInDate > getToday())
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "A future check-in cannot be decided.",
        );
      const existing = await deps.repo.getCheckInByDate(
        member.id,
        input.checkInDate,
      );
      if (existing && existing.status !== "proposed")
        return toCheckInOut(member.shortcode, existing);
      const programs = await deps.repo.listPrograms(member.id);
      const programRow =
        programs.find(
          (p) =>
            p.effectiveFrom <= input.checkInDate &&
            (p.effectiveTo == null || p.effectiveTo >= input.checkInDate),
        ) ?? null;
      if (!programRow) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Configure a coaching program effective on or before the check-in date.",
        );
      }

      if (
        mostRecentCheckInDate(input.checkInDate, programRow.checkInWeekday) !==
        input.checkInDate
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Choose the scheduled weekly check-in day.",
        );
      }

      const [computed, recentCheckIns] = await Promise.all([
        computeCausalRange({
          member,
          requestedFrom: shiftPlainDate(input.checkInDate, -13),
          toDate: input.checkInDate,
          persistFrom: shiftPlainDate(input.checkInDate, -13),
          programs,
        }),
        deps.repo.listCheckIns(member.id),
      ]);

      const previousTargetKcal = findPreviousTargetKcal(
        programRow,
        recentCheckIns,
        input.checkInDate,
      );
      const proposal = buildCheckInProposal({
        checkInDate: input.checkInDate,
        program: toProgramConfig(programRow),
        seriesUpToCheckIn: computed.allStates,
        previousTargetKcal,
      });

      let status: CoachingCheckInOut["status"];
      let acceptedTargetKcal: number | null = null;
      let acceptedMacroTargets = null;

      if (input.decision === "skip") {
        status = "skipped";
      } else if (input.decision === "accept") {
        status = proposal.isHeld ? "held" : "accepted";
        acceptedTargetKcal = proposal.proposedTargetKcal;
        acceptedMacroTargets = proposal.proposedMacroTargets;
      } else {
        const effectiveFloor = Math.max(
          COACHING_MIN_CALORIE_FLOOR_KCAL,
          programRow.calorieFloorKcal,
        );
        const editedKcal = input.editedTargetKcal!;
        if (editedKcal < effectiveFloor) {
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            `Edited calorie target cannot be below safety floor (${effectiveFloor} kcal/day).`,
          );
        }
        status = "edited";
        const editedMacros = buildWeeklyMacroTargets({
          averageKcal: editedKcal,
          referenceWeightKg:
            proposal.trendWeightKg ?? programRow.targetWeightKg ?? 75,
          calorieFloorKcal: effectiveFloor,
          proteinTargetMode:
            input.editedProteinG != null
              ? "fixed_grams"
              : programRow.proteinTargetMode,
          proteinTargetValue:
            input.editedProteinG ?? programRow.proteinTargetValue,
          fatSharePct: input.editedFatSharePct ?? programRow.fatSharePct,
          dayDistribution:
            input.editedDayDistribution ?? programRow.dayDistribution,
        });
        acceptedTargetKcal = editedMacros.targets.average.kcal;
        acceptedMacroTargets = editedMacros.targets;
      }

      const saved = await deps.repo.upsertCheckIn({
        memberId: member.id,
        programId: programRow.id,
        checkInDate: input.checkInDate,
        windowFrom: proposal.windowFrom,
        windowTo: proposal.windowTo,
        algorithmVersion: COACHING_ALGORITHM_VERSION,
        status,
        proposal,
        acceptedTargetKcal,
        acceptedMacroTargets,
        editedReason: input.reason ?? null,
        decidedByUserId: actor.userId,
        decidedAt: getNow(),
      });

      return toCheckInOut(member.shortcode, saved);
    },

    async listCheckIns(
      actor: ActorContext,
      input: ListCoachingCheckInsInput,
    ): Promise<ListCoachingCheckInsOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      await deps.requireHealthAccess(actor, member.id, "read");

      const rows = await deps.repo.listCheckIns(member.id, input.limit);
      return {
        memberId: member.shortcode,
        items: rows.map((r) => toCheckInOut(member.shortcode, r)),
      };
    },

    async recompute(
      actor: ActorContext,
      input: RecomputeCoachingInput,
    ): Promise<RecomputeCoachingOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      assertInteractiveOwner(actor, member);
      await deps.requireHealthAccess(actor, member.id, "history");

      const today = getToday();
      const to = input.to ?? today;
      const historySummary = await deps.repo.getHistorySummary(member.id);
      const from =
        input.from ?? historySummary.earliestDate ?? shiftPlainDate(to, -29);

      const computed = await computeCausalRange({
        member,
        requestedFrom: from,
        toDate: to,
        persistFrom: from,
      });

      return {
        memberId: member.shortcode,
        algorithmVersion: COACHING_ALGORITHM_VERSION,
        from,
        to,
        recomputedDays: computed.requestedStates.length,
      };
    },

    // -----------------------------------------------------------------------
    // Gated MCP Capabilities (Read-only summary/history + Owner history batch)
    // -----------------------------------------------------------------------

    async readSummary(
      actor: ActorContext,
      input: ReadCoachingSummaryInput,
    ): Promise<ReadCoachingSummaryOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      await deps.requireHealthAccess(actor, member.id, "read");

      const to = input.to ?? getToday();
      const from = input.from ?? shiftPlainDate(to, -29);

      const [computed, recentCheckIns, historySummary] = await Promise.all([
        computeCausalRange({
          member,
          requestedFrom: from,
          toDate: to,
        }),
        deps.repo.listCheckIns(member.id, 8),
        deps.repo.getHistorySummary(member.id),
      ]);

      const activeProgram =
        computed.programs.find(
          (p) =>
            p.effectiveFrom <= to &&
            (p.effectiveTo == null || p.effectiveTo >= to),
        ) ?? null;
      const latest =
        computed.requestedStates[computed.requestedStates.length - 1] ?? null;

      return {
        memberId: member.shortcode,
        algorithmVersion: COACHING_ALGORITHM_VERSION,
        from,
        to,
        program: activeProgram
          ? toProgramOut(member.shortcode, activeProgram)
          : null,
        latestState: latest
          ? toDailyStateOut(latest, input.includeBenchmarks)
          : null,
        dailyStates: computed.requestedStates.map((s) =>
          toDailyStateOut(s, input.includeBenchmarks),
        ),
        recentCheckIns: recentCheckIns.map((c) =>
          toCheckInOut(member.shortcode, c),
        ),
        historySummary,
        disclaimer: COACHING_DISCLAIMER,
      };
    },

    async readHistory(
      actor: ActorContext,
      input: ReadCoachingHistoryInput,
    ): Promise<ReadCoachingHistoryOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      await deps.requireHealthAccess(actor, member.id, "read");

      const cursor = input.cursor ? decodeHistoryCursor(input.cursor) : null;
      const { rows, hasMore } = await deps.repo.readHistoryPage({
        memberId: member.id,
        recordKinds: input.recordKinds,
        source: input.source,
        from: input.from,
        to: input.to,
        includeDeleted: input.includeDeleted,
        limit: input.limit,
        cursor,
      });

      const lastRow = rows[rows.length - 1];
      return {
        memberId: member.shortcode,
        items: rows.map((r) => toHistoryRecordOut(member.shortcode, r)),
        nextCursor: hasMore && lastRow ? encodeHistoryCursor(lastRow) : null,
      };
    },

    async upsertHistoryBatch(
      actor: ActorContext,
      input: UpsertCoachingHistoryBatchInput,
    ): Promise<CoachingHistoryBatchReceiptOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      await deps.requireHealthAccess(actor, member.id, "history");

      // Deterministic request hash over normalized batch contents (excluding dryRun)
      const requestHash = await sha256Hex(
        canonicalJson({
          op: "upsert",
          memberId: member.shortcode,
          source: input.source,
          sourcePrecedenceRank: input.sourcePrecedenceRank,
          allowRestore: input.allowRestore,
          records: input.records.map((r) => ({
            date: r.date,
            externalKey: r.externalKey,
            sourcePrecedenceRank:
              r.sourcePrecedenceRank ?? input.sourcePrecedenceRank,
            provenanceNote: r.provenanceNote ?? null,
            payload: r.payload,
          })),
        }),
      );

      // Idempotent replay check (committed batches only)
      const existingBatch = await deps.repo.getHistoryBatch(
        member.id,
        input.batchKey,
      );
      if (existingBatch) {
        if (existingBatch.requestHash !== requestHash) {
          throw createAppError(
            "RUN_OPERATION_REPLAY_CONFLICT",
            "Batch key was already committed with different contents; supply a new batchKey.",
          );
        }
        return {
          memberId: member.shortcode,
          batchKey: existingBatch.batchKey,
          source: existingBatch.source,
          dryRun: input.dryRun,
          replayed: true,
          counts: existingBatch.counts,
          affectedFrom: existingBatch.affectedFrom,
          affectedTo: existingBatch.affectedTo,
          recomputedDays: existingBatch.recomputedDays,
        };
      }

      const identities: HistoryRecordIdentity[] = input.records.map((r) => ({
        recordKind: r.payload.kind,
        externalKey: r.externalKey,
      }));
      const existingRows = await deps.repo.findHistoryByIdentities(
        member.id,
        input.source,
        identities,
      );
      const existingByIdentity = new Map(
        existingRows.map((row) => [
          `${row.recordKind}:${row.externalKey}`,
          row,
        ]),
      );

      const counts: CoachingHistoryBatchCounts = {
        total: input.records.length,
        created: 0,
        updated: 0,
        unchanged: 0,
        deleted: 0,
        skippedTombstoned: 0,
      };
      const upserts: UpsertHistoryRowInput[] = [];
      const affectedDates: string[] = [];

      for (const record of input.records) {
        const recordKind = record.payload.kind;
        const rank = record.sourcePrecedenceRank ?? input.sourcePrecedenceRank;
        const provenanceNote = record.provenanceNote ?? null;
        const payloadHash = await sha256Hex(canonicalJson(record.payload));
        const existing = existingByIdentity.get(
          `${recordKind}:${record.externalKey}`,
        );

        if (!existing) {
          counts.created++;
          affectedDates.push(record.date);
          upserts.push({
            memberId: member.id,
            recordKind,
            date: record.date,
            source: input.source,
            externalKey: record.externalKey,
            sourcePrecedenceRank: rank,
            payload: record.payload,
            payloadHash,
            provenanceNote,
            batchKey: input.batchKey,
            revision: 1,
            restore: false,
          });
          continue;
        }

        if (existing.deletedAt != null) {
          if (!input.allowRestore) {
            counts.skippedTombstoned++;
            continue;
          }
          counts.updated++;
          affectedDates.push(existing.date, record.date);
          upserts.push({
            memberId: member.id,
            recordKind,
            date: record.date,
            source: input.source,
            externalKey: record.externalKey,
            sourcePrecedenceRank: rank,
            payload: record.payload,
            payloadHash,
            provenanceNote,
            batchKey: input.batchKey,
            revision: existing.revision + 1,
            restore: true,
          });
          continue;
        }

        const sameContent =
          existing.payloadHash === payloadHash &&
          existing.date === record.date &&
          existing.sourcePrecedenceRank === rank &&
          (existing.provenanceNote ?? null) === provenanceNote;

        if (sameContent) {
          counts.unchanged++;
          continue;
        }

        counts.updated++;
        affectedDates.push(existing.date, record.date);
        upserts.push({
          memberId: member.id,
          recordKind,
          date: record.date,
          source: input.source,
          externalKey: record.externalKey,
          sourcePrecedenceRank: rank,
          payload: record.payload,
          payloadHash,
          provenanceNote,
          batchKey: input.batchKey,
          revision: existing.revision + 1,
          restore: false,
        });
      }

      affectedDates.sort();
      const affectedFrom = affectedDates[0] ?? null;
      const affectedTo = affectedDates[affectedDates.length - 1] ?? null;

      if (input.dryRun) {
        return {
          memberId: member.shortcode,
          batchKey: input.batchKey,
          source: input.source,
          dryRun: true,
          replayed: false,
          counts,
          affectedFrom,
          affectedTo,
          recomputedDays: 0,
        };
      }

      await deps.repo.commitHistoryUpsertBatch({
        upserts,
        batch: {
          memberId: member.id,
          batchKey: input.batchKey,
          source: input.source,
          requestHash,
          affectedFrom,
          affectedTo,
          counts,
          recomputedDays: 0,
          actorUserId: actor.userId,
          oauthClientId: actor.oauthClientId,
        },
      });

      let recomputedDays = 0;
      if (input.recompute && affectedFrom != null && affectedTo != null) {
        const today = getToday();
        const recomputeTo = today > affectedTo ? today : affectedTo;
        const computed = await computeCausalRange({
          member,
          requestedFrom: affectedFrom,
          toDate: recomputeTo,
          persistFrom: affectedFrom,
        });
        recomputedDays = computed.requestedStates.length;
        await deps.repo.updateHistoryBatchRecomputedDays(
          member.id,
          input.batchKey,
          recomputedDays,
        );
      }

      return {
        memberId: member.shortcode,
        batchKey: input.batchKey,
        source: input.source,
        dryRun: false,
        replayed: false,
        counts,
        affectedFrom,
        affectedTo,
        recomputedDays,
      };
    },

    async deleteHistoryBatch(
      actor: ActorContext,
      input: DeleteCoachingHistoryBatchInput,
    ): Promise<CoachingHistoryBatchReceiptOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      await deps.requireHealthAccess(actor, member.id, "history");

      const requestHash = await sha256Hex(
        canonicalJson({
          op: "delete",
          memberId: member.shortcode,
          source: input.source,
          reason: input.reason,
          targets: input.targets,
        }),
      );

      const existingBatch = await deps.repo.getHistoryBatch(
        member.id,
        input.batchKey,
      );
      if (existingBatch) {
        if (existingBatch.requestHash !== requestHash) {
          throw createAppError(
            "RUN_OPERATION_REPLAY_CONFLICT",
            "Batch key was already committed with different contents; supply a new batchKey.",
          );
        }
        return {
          memberId: member.shortcode,
          batchKey: existingBatch.batchKey,
          source: existingBatch.source,
          dryRun: input.dryRun,
          replayed: true,
          counts: existingBatch.counts,
          affectedFrom: existingBatch.affectedFrom,
          affectedTo: existingBatch.affectedTo,
          recomputedDays: existingBatch.recomputedDays,
        };
      }

      let liveTargets: CoachingHistoryRecordRow[];
      let requestedTotal: number;

      if (input.targets.mode === "keys") {
        requestedTotal = input.targets.keys.length;
        const rows = await deps.repo.findHistoryByIdentities(
          member.id,
          input.source,
          input.targets.keys,
        );
        liveTargets = rows.filter((r) => r.deletedAt == null);
      } else {
        liveTargets = await deps.repo.listLiveHistoryForDeleteRange(
          member.id,
          input.source,
          input.targets.recordKinds,
          input.targets.from,
          input.targets.to,
        );
        requestedTotal = liveTargets.length;
      }

      let affectedFrom: string | null = null;
      let affectedTo: string | null = null;
      for (const row of liveTargets) {
        if (affectedFrom == null || row.date < affectedFrom)
          affectedFrom = row.date;
        if (affectedTo == null || row.date > affectedTo) affectedTo = row.date;
      }

      const counts: CoachingHistoryBatchCounts = {
        total: requestedTotal,
        created: 0,
        updated: 0,
        unchanged: Math.max(0, requestedTotal - liveTargets.length),
        deleted: liveTargets.length,
        skippedTombstoned: 0,
      };

      if (input.dryRun) {
        return {
          memberId: member.shortcode,
          batchKey: input.batchKey,
          source: input.source,
          dryRun: true,
          replayed: false,
          counts,
          affectedFrom,
          affectedTo,
          recomputedDays: 0,
        };
      }

      await deps.repo.commitHistoryDeleteBatch({
        memberId: member.id,
        source: input.source,
        identities: liveTargets.map((r) => ({
          recordKind: r.recordKind,
          externalKey: r.externalKey,
        })),
        reason: input.reason,
        batchKey: input.batchKey,
        deletedAt: getNow(),
        batch: {
          memberId: member.id,
          batchKey: input.batchKey,
          source: input.source,
          requestHash,
          affectedFrom,
          affectedTo,
          counts,
          recomputedDays: 0,
          actorUserId: actor.userId,
          oauthClientId: actor.oauthClientId,
        },
      });

      let recomputedDays = 0;
      if (input.recompute && affectedFrom != null && affectedTo != null) {
        const today = getToday();
        const recomputeTo = today > affectedTo ? today : affectedTo;
        const computed = await computeCausalRange({
          member,
          requestedFrom: affectedFrom,
          toDate: recomputeTo,
          persistFrom: affectedFrom,
        });
        recomputedDays = computed.requestedStates.length;
        await deps.repo.updateHistoryBatchRecomputedDays(
          member.id,
          input.batchKey,
          recomputedDays,
        );
      }

      return {
        memberId: member.shortcode,
        batchKey: input.batchKey,
        source: input.source,
        dryRun: false,
        replayed: false,
        counts,
        affectedFrom,
        affectedTo,
        recomputedDays,
      };
    },
  };
}

export function createDefaultCoachingService(
  db: Database,
  usdaClient: UsdaFoodBatchPort,
) {
  return createCoachingService({
    repo: createPostgresCoachingRepository(db),
    getHealthWeights: (memberId, from, to) =>
      getHealthWeights(db, memberId, from, to),
    requireHealthAccess: (actor, memberId, scope) =>
      requireHealthAccess(db, actor, memberId, scope),
    getNutritionRange: (from, to) =>
      getNutritionRange(db, usdaClient, from, to),
  });
}
