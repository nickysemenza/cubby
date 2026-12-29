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
  type CoachingHistorySummaryOut,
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
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  LedgerPartyId,
  LedgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import type { mealNutritionOut } from "@cubby/schemas/meal";
import type { MeasureEstimate } from "@cubby/schemas/nutrition";
import { z } from "zod";

import {
  createPostgresCoachingRepository,
  listDirtyCoachingMembers,
  type CoachingCheckInRow,
  type CoachingDailyStateRow,
  type CoachingDayReviewRow,
  type CoachingHistoryRecordRow,
  type CoachingProgramRow,
  type CoachingRepository,
  type DiaryDayCacheWrite,
  type HistoryRecordIdentity,
  type ResolvedCoachingMember,
  type UpsertHistoryRowInput,
} from "~/domains/coaching/server/repo/coaching";
import {
  getDiaryAndWeightEvidenceStart,
  getDiaryDayStamps,
  type DiaryDayStamp,
} from "~/domains/coaching/server/repo/diary-evidence";
import {
  evaluateReadiness,
  summarizeReplay,
} from "~/domains/coaching/server/service/readiness";
import {
  getHealthWeights,
  isHealthConnected,
  requireHealthAccess,
} from "~/domains/health/server/repo/archive";
import { getNutritionRange } from "~/domains/meal/server/service/meal-nutrition.service";
import type { UsdaFoodBatchPort } from "~/domains/usda-food/server/repo/usda-helpers";
import {
  buildCheckInProposal,
  buildWeeklyMacroTargets,
  computeCoachingSeries,
  DEFAULT_SOURCE_PRECEDENCE,
  enumeratePlainDates,
  mealSlotsForMealType,
  mostRecentCheckInDate,
  plainDateDayOfWeek,
  summarizeCoachingDiagnostics,
  type CoachingMealSlot,
  type CoachingProgramConfig,
  type ComputedDayState,
  type DiaryDayInput,
} from "~/lib/coaching-algorithm";
import {
  householdLocalDate,
  plainDateDaysBetween,
  shiftPlainDate,
} from "~/lib/household-date";
import { getUsdaReleaseEnv } from "~/server/cf-env";
import type { Database } from "~/server/db";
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
  /** Whether an iPhone currently shares this member's Apple Health data. */
  isHealthConnected: (memberId: LedgerPartyId) => Promise<boolean>;
  getNutritionRange: (
    from: string,
    to: string,
    options: { asOf: Date; memberId: LedgerPartyId },
  ) => Promise<Map<string, MealNutritionRangeOut>>;
  /**
   * Per-day evidence stamps for the member's Diary. When absent, every read
   * hydrates the whole range and nothing is cached.
   */
  getDiaryDayStamps?: (
    memberId: LedgerPartyId,
    from: string,
    to: string,
  ) => Promise<Map<string, DiaryDayStamp>>;
  /** Earliest Diary food or Health weigh-in date for the member. */
  getEvidenceStart?: (memberId: LedgerPartyId) => Promise<string | null>;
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

function extractEstimateValue(
  estimate: MeasureEstimate,
  allowCalorieProxy = false,
): number | null {
  if (estimate.status !== "complete") return null;
  const { coverage, lower, upper } = estimate;
  if (
    coverage.covered !== coverage.total ||
    (coverage.alternativesCovered !== coverage.alternativesTotal &&
      (!allowCalorieProxy || !coverage.alternativesCovered))
  ) {
    return null;
  }
  if (upper == null || upper === lower) return lower;
  const { mean } = coverage;
  return mean != null && mean >= lower && mean <= upper ? mean : null;
}

/** Bumped whenever `extractDiaryDay` output changes shape or meaning. */
const DIARY_EXTRACT_VERSION = "d8";
const DIARY_CACHE_TTL_MS = 21 * 24 * 60 * 60 * 1000;
const DIARY_CACHE_JITTER_DAYS = 7;
/** Dirty days closer than this are hydrated in one range read. */
const DIARY_HYDRATE_MERGE_GAP_DAYS = 3;
const DIARY_HYDRATE_MAX_DAYS = 90;
// A bad date should fail explicitly instead of materializing millennia of days.
const MAX_SYNCHRONOUS_REPLAY_DAYS = 50 * 366;

/**
 * Summarize one member's Diary day from the household nutrition read. Eaten
 * foods (`logged` and `assumed_eaten`) count once; planned and skipped foods
 * only inform review prompts.
 */
const staleCoachingNutrition = () =>
  createAppError(
    "CONSTRAINT_VIOLATION",
    "Linked food totals are stale. Retry the check-in after they refresh.",
  );

function extractDiaryDay(
  summary: MealNutritionRangeOut,
  date: string,
  memberShortcode: LedgerPartyShortcode,
): { input: DiaryDayInput | null; settlesAt: Date | null } {
  const person = summary.people.find((p) => p.eater.id === memberShortcode);
  if (!person) return { input: null, settlesAt: null };

  let eatenFoodCount = 0;
  let plannedFoodCount = 0;
  let skippedFoodCount = 0;
  let eatenHasEstimates = person.hasEstimates;
  const slots = new Set<CoachingMealSlot>();

  for (const food of person.foods) {
    const state = food.intakeState;
    if (state === "logged" || state === "assumed_eaten") {
      eatenFoodCount++;
      if (food.isEstimate) eatenHasEstimates = true;
      const mealType = fieldValueOf(food.meal.fields.mealType);
      for (const slot of mealSlotsForMealType(mealType)) slots.add(slot);
    } else if (state === "planned") {
      plannedFoodCount++;
    } else if (state === "skipped") {
      skippedFoodCount++;
    }
  }

  const kcalEst = person.totals.nutrition.kcal;
  // A missing alternative brand is not a missing food. Use only supported
  // calorie estimates and keep the stricter macro and target rules intact.
  const kcal = eatenFoodCount > 0 ? extractEstimateValue(kcalEst, true) : null;
  if (
    kcal != null &&
    kcalEst.status === "complete" &&
    kcalEst.coverage.alternativesCovered !== kcalEst.coverage.alternativesTotal
  ) {
    eatenHasEstimates = true;
  }
  const kcalStatus = eatenFoodCount === 0 ? "empty" : kcalEst.status;
  const eaten = eatenFoodCount > 0;
  const macro = (estimate: MeasureEstimate) =>
    eaten ? extractEstimateValue(estimate) : null;

  return {
    input: {
      date,
      kcal,
      kcalStatus,
      proteinG: macro(person.totals.nutrition.protein),
      carbsG: macro(person.totals.nutrition.carbs),
      fatG: macro(person.totals.nutrition.fat),
      fiberG: macro(person.totals.nutrition.fiber),
      eatenFoodCount,
      plannedFoodCount,
      skippedFoodCount,
      hasEstimates: eatenHasEstimates,
      mealSlots: [...slots].sort(),
    },
    settlesAt: person.nextTransitionAt ?? null,
  };
}

/** Group sorted dates into contiguous read ranges, merging short gaps. */
function groupDiaryHydrationRuns(
  dates: readonly string[],
): Array<{ from: string; to: string }> {
  const runs: Array<{ from: string; to: string }> = [];
  for (const date of dates) {
    const last = runs[runs.length - 1];
    if (
      last &&
      plainDateDaysBetween(last.to, date) <= DIARY_HYDRATE_MERGE_GAP_DAYS &&
      plainDateDaysBetween(last.from, date) < DIARY_HYDRATE_MAX_DAYS
    ) {
      last.to = date;
    } else {
      runs.push({ from: date, to: date });
    }
  }
  return runs;
}

function diaryCacheExpiry(now: Date, date: string): Date {
  // Spread expiries so a first full fill does not expire all at once.
  let h = 0;
  for (let i = 0; i < date.length; i++) h = (h * 31 + date.charCodeAt(i)) | 0;
  const jitterDays = Math.abs(h) % DIARY_CACHE_JITTER_DAYS;
  return new Date(
    now.getTime() + DIARY_CACHE_TTL_MS + jitterDays * 24 * 60 * 60 * 1000,
  );
}

/** Persisted columns of a daily state, used to skip unchanged rows. */
function persistedStateKey(
  state: Pick<
    CoachingDailyStateRow,
    | "algorithmVersion"
    | "scaleWeightKg"
    | "weightSource"
    | "trendWeightKg"
    | "weightVelocityKgPerWeek"
    | "intakeKcal"
    | "intakeProteinG"
    | "intakeCarbsG"
    | "intakeFatG"
    | "intakeFiberG"
    | "intakeSource"
    | "dayCompleteness"
    | "completenessSource"
    | "hasEstimates"
    | "expenditureKcal"
    | "expenditureUncertaintyKcal"
    | "isHeld"
    | "holdReason"
    | "confidence"
    | "inputFingerprint"
  > & {
    payload?: CoachingDailyStateRow["payload"];
  },
): string {
  return JSON.stringify([
    state.algorithmVersion,
    state.scaleWeightKg,
    state.weightSource,
    state.trendWeightKg,
    state.weightVelocityKgPerWeek,
    state.intakeKcal,
    state.intakeProteinG,
    state.intakeCarbsG,
    state.intakeFatG,
    state.intakeFiberG,
    state.intakeSource,
    state.dayCompleteness,
    state.completenessSource,
    state.hasEstimates,
    state.expenditureKcal,
    state.expenditureUncertaintyKcal,
    state.isHeld,
    state.holdReason,
    state.confidence,
    state.inputFingerprint,
    state.payload == null ? null : canonicalJson(state.payload),
  ]);
}

function replayPayload(
  state: ComputedDayState,
): NonNullable<CoachingDailyStateRow["payload"]> {
  return {
    needsReview: state.needsReview,
    reviewReason: state.reviewReason,
    eatenFoodCount: state.eatenFoodCount,
    plannedFoodCount: state.plannedFoodCount,
    skippedFoodCount: state.skippedFoodCount,
    expenditureStatus: state.expenditureStatus,
    lastExpenditureUpdateDate: state.lastExpenditureUpdateDate,
    updateBreakdown: state.updateBreakdown,
    wasInnovationClipped: state.wasInnovationClipped,
    benchmarks: state.benchmarks,
  };
}

function dailyStateFromRow(
  row: CoachingDailyStateRow,
): ComputedDayState | null {
  if (!row.payload || row.algorithmVersion !== COACHING_ALGORITHM_VERSION) {
    return null;
  }
  return {
    date: row.date,
    algorithmVersion: row.algorithmVersion,
    scaleWeightKg: row.scaleWeightKg,
    weightSource: row.weightSource,
    trendWeightKg: row.trendWeightKg,
    weightVelocityKgPerWeek: row.weightVelocityKgPerWeek,
    intakeKcal: row.intakeKcal,
    intakeProteinG: row.intakeProteinG,
    intakeCarbsG: row.intakeCarbsG,
    intakeFatG: row.intakeFatG,
    intakeFiberG: row.intakeFiberG,
    intakeSource: row.intakeSource,
    dayCompleteness: row.dayCompleteness,
    completenessSource: row.completenessSource,
    hasEstimates: row.hasEstimates,
    needsReview: row.payload.needsReview,
    reviewReason: row.payload.reviewReason,
    eatenFoodCount: row.payload.eatenFoodCount,
    plannedFoodCount: row.payload.plannedFoodCount,
    skippedFoodCount: row.payload.skippedFoodCount,
    expenditureKcal: row.expenditureKcal,
    expenditureUncertaintyKcal: row.expenditureUncertaintyKcal,
    isHeld: row.isHeld,
    holdReason: row.holdReason,
    confidence: row.confidence,
    expenditureStatus: row.payload.expenditureStatus,
    lastExpenditureUpdateDate: row.payload.lastExpenditureUpdateDate,
    updateBreakdown: row.payload.updateBreakdown,
    wasInnovationClipped: row.payload.wasInnovationClipped,
    benchmarks: row.payload.benchmarks,
    inputFingerprint: row.inputFingerprint,
  };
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
    expenditureStatus: state.expenditureStatus,
    updateBreakdown: state.updateBreakdown,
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

  // Keep program baselines immutable. Each accepted target applies from the
  // check-in date until the next decision or the next version of that program.
  function targetTimeline(
    programs: readonly CoachingProgramRow[],
    decisions: readonly CoachingCheckInRow[],
  ) {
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

  /**
   * Load one member's Diary inputs for `[from, to]`, reusing cached day
   * summaries whose evidence stamp still matches and hydrating only the
   * changed days. Cache writes are best effort: a failed write never fails
   * the read, and the next read simply hydrates again.
   */
  async function loadDiaryInputs(
    member: ResolvedCoachingMember,
    from: string,
    to: string,
    options: { asOf: Date; revision: string | null; forceFrom?: string },
  ): Promise<{
    diaryByDate: Map<string, DiaryDayInput>;
    nutritionStale: boolean;
  }> {
    const diaryByDate = new Map<string, DiaryDayInput>();
    let nutritionStale = false;
    const readDay = (
      date: string,
      summary: MealNutritionRangeOut | undefined,
    ) => {
      if (!summary) return { input: null, settlesAt: null, stale: false };
      const stale =
        summary.people.find((p) => p.eater.id === member.shortcode)?.totals
          .stale === true;
      nutritionStale ||= stale;
      return { ...extractDiaryDay(summary, date, member.shortcode), stale };
    };
    if (from > to) return { diaryByDate, nutritionStale };
    const hydration = { asOf: options.asOf, memberId: member.id };
    if (!deps.getDiaryDayStamps) {
      const nutrition = await deps.getNutritionRange(from, to, hydration);
      for (const [date, summary] of nutrition) {
        const { input } = readDay(date, summary);
        if (input) diaryByDate.set(date, input);
      }
      return { diaryByDate, nutritionStale };
    }

    const [stamps, cachedRows] = await Promise.all([
      deps.getDiaryDayStamps(member.id, from, to),
      // Include earlier rows so deleting the first evidence also removes its cache.
      deps.repo.listDiaryDayCache(member.id, "0001-01-01", to),
    ]);
    const now = options.asOf;
    const cached = new Map(cachedRows.map((row) => [row.date, row]));
    const dirty = new Set<string>();
    for (const [date, evidence] of stamps) {
      const row = cached.get(date);
      const stamp = `${DIARY_EXTRACT_VERSION}:${evidence.stamp}`;
      if (
        evidence.cacheable &&
        (options.forceFrom == null || date < options.forceFrom) &&
        row != null &&
        row.stamp === stamp &&
        row.expiresAt > now &&
        (row.settlesAt == null || row.settlesAt > now)
      ) {
        if (row.payload) diaryByDate.set(date, row.payload);
      } else {
        dirty.add(date);
      }
    }
    const orphaned = cachedRows
      .filter((row) => !stamps.has(row.date))
      .map((row) => row.date);

    const writes: DiaryDayCacheWrite[] = [];
    for (const run of groupDiaryHydrationRuns([...dirty].sort())) {
      const nutrition = await deps.getNutritionRange(
        run.from,
        run.to,
        hydration,
      );
      for (const date of enumeratePlainDates(run.from, run.to)) {
        if (!dirty.has(date)) continue;
        const evidence = stamps.get(date);
        if (!evidence) continue;
        const summary = nutrition.get(date);
        const { input, settlesAt, stale } = readDay(date, summary);
        if (input) diaryByDate.set(date, input);
        if (!stale && evidence.cacheable && input?.kcalStatus !== "pending") {
          writes.push({
            date,
            stamp: `${DIARY_EXTRACT_VERSION}:${evidence.stamp}`,
            payload: input,
            settlesAt,
            expiresAt: diaryCacheExpiry(now, date),
          });
        }
      }
    }

    if (member.isOwner && options.revision != null) {
      try {
        await deps.repo.upsertDiaryDayCache(
          member.id,
          writes,
          options.revision,
        );
        await deps.repo.deleteDiaryDayCache(
          member.id,
          orphaned,
          options.revision,
        );
      } catch {
        // SILENT: the next read can rebuild the cache.
      }
    }
    return { diaryByDate, nutritionStale };
  }

  /**
   * Earliest date with any evidence that can influence this member's replay.
   * Starting every replay here makes a day's state independent of which
   * range was requested.
   */
  function replayAnchor(params: {
    evidenceStart: string | null;
    historyEarliest: string | null;
    programs: readonly CoachingProgramRow[];
    reviews: readonly CoachingDayReviewRow[];
  }): string | null {
    let anchor: string | null = null;
    const consider = (date: string | null | undefined) => {
      if (date != null && (anchor == null || date < anchor)) anchor = date;
    };
    consider(params.evidenceStart);
    consider(params.historyEarliest);
    for (const p of params.programs) consider(p.effectiveFrom);
    for (const r of params.reviews) consider(r.date);
    return anchor;
  }

  /**
   * Replay the member's strictly causal series from their earliest evidence
   * through `toDate`. Only the Diary read is expensive, and it is cached per
   * day; the energy-balance filter itself is cheap enough to replay fully.
   */
  async function replay(params: {
    member: ResolvedCoachingMember;
    requestedFrom: string;
    toDate: string;
    forceDiaryFrom?: string;
  }): Promise<{
    today: string;
    nutritionStale: boolean;
    allStates: ComputedDayState[];
    requestedStates: ComputedDayState[];
    rawPrograms: readonly CoachingProgramRow[];
    programs: readonly CoachingProgramRow[];
    checkIns: readonly CoachingCheckInRow[];
    reviewsByDate: Map<string, CoachingDayReviewRow>;
    historySummary: CoachingHistorySummaryOut;
    revision: string | null;
  }> {
    const memberId = params.member.id;
    const asOf = getNow();
    const today = householdLocalDate(asOf);
    const revision = params.member.isOwner
      ? await deps.repo.getReplayRevision(memberId)
      : null;
    const [rawPrograms, checkIns, reviews, historySummary, evidenceStart] =
      await Promise.all([
        deps.repo.listPrograms(memberId),
        deps.repo.listCheckIns(memberId),
        deps.repo.listDayReviews(memberId),
        deps.repo.getHistorySummary(memberId),
        deps.getEvidenceStart?.(memberId) ?? Promise.resolve(null),
      ]);
    const programs = targetTimeline(rawPrograms, checkIns);

    const anchor = replayAnchor({
      evidenceStart,
      historyEarliest: historySummary.earliestDate,
      programs: rawPrograms,
      reviews,
    });
    const computeFrom =
      anchor && anchor <= params.toDate ? anchor : params.requestedFrom;
    if (
      plainDateDaysBetween(
        computeFrom < params.requestedFrom ? computeFrom : params.requestedFrom,
        params.toDate,
      ) >= MAX_SYNCHRONOUS_REPLAY_DAYS
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Coaching history spans more than 50 years. Check the dates on the earliest evidence and the requested period.",
      );
    }

    const [
      healthWeightsByDate,
      { diaryByDate, nutritionStale },
      historicalRows,
    ] = await Promise.all([
      deps.getHealthWeights(memberId, computeFrom, params.toDate),
      loadDiaryInputs(params.member, computeFrom, params.toDate, {
        asOf,
        revision,
        forceFrom: params.forceDiaryFrom,
      }),
      deps.repo.listLiveHistoryForRange(memberId, computeFrom, params.toDate),
    ]);

    const reviewsByDate = new Map(reviews.map((r) => [r.date, r]));
    const seriesInputs = {
      from: computeFrom,
      to: params.toDate,
      asOfToday: today,
      programs: programs.map(toProgramConfig),
      healthWeightsByDate,
      diaryByDate,
      historicalRecords: historicalRows.map((r) => ({
        recordKind: r.recordKind,
        date: r.date,
        source: r.source,
        externalKey: r.externalKey,
        sourcePrecedenceRank: r.sourcePrecedenceRank,
        payload: r.payload,
      })),
      dayReviewsByDate: new Map(
        reviews.map((r) => [
          r.date,
          { date: r.date, completeness: r.completeness, note: r.note },
        ]),
      ),
    };
    const allStates = computeCoachingSeries(seriesInputs);
    // Chart padding must never contribute to the rolling evidence window.
    const padding =
      params.requestedFrom < computeFrom
        ? computeCoachingSeries({
            ...seriesInputs,
            from: params.requestedFrom,
            to: shiftPlainDate(computeFrom, -1),
          })
        : [];
    const requestedStates = padding.concat(
      allStates.filter(
        (s) => s.date >= params.requestedFrom && s.date <= params.toDate,
      ),
    );
    return {
      today,
      nutritionStale,
      allStates,
      requestedStates,
      rawPrograms,
      programs,
      checkIns,
      reviewsByDate,
      historySummary,
      revision,
    };
  }

  /**
   * Persist the replayed snapshot after an owner write. Rows whose persisted
   * columns are unchanged are skipped, so a correction rewrites only the days
   * it actually moved. Returns the number of days checked from `from`.
   */
  async function persistReplay(
    member: ResolvedCoachingMember,
    from: string,
    options: {
      forceDiaryFrom?: string;
      to?: string;
      persistAll?: boolean;
    } = {},
  ): Promise<number> {
    const today = getToday();
    const to = options.to ?? (today >= from ? today : from);
    const priorReplayState = await deps.repo.getReplayState?.(member.id);
    const computed = await replay({
      member,
      requestedFrom: from,
      toDate: to,
      forceDiaryFrom: options.forceDiaryFrom,
    });
    if (computed.nutritionStale) return 0;
    if (deps.repo.getReplayState) {
      await persistSnapshot(
        member,
        computed,
        to,
        priorReplayState?.writeToken ?? null,
      );
    } else {
      const toPersist = options.persistAll
        ? computed.allStates
        : computed.requestedStates;
      const existing = await deps.repo.listDailyStates(
        member.id,
        toPersist[0]?.date ?? from,
        to,
      );
      const existingKey = new Map(
        existing.map((row) => [
          row.date,
          persistedStateKey({ ...row, payload: null }),
        ]),
      );
      await deps.repo.upsertDailyStates(
        member.id,
        toPersist.filter(
          (state) => existingKey.get(state.date) !== persistedStateKey(state),
        ),
        computed.revision,
      );
    }
    return computed.requestedStates.length;
  }

  async function persistSnapshot(
    member: ResolvedCoachingMember,
    computed: Awaited<ReturnType<typeof replay>>,
    to: string,
    expectedToken: string | null,
  ) {
    const first = computed.allStates[0];
    if (!member.isOwner || !first || computed.revision == null) return;
    const existing = await deps.repo.listDailyStates(member.id, first.date, to);
    const existingKey = new Map(
      existing.map((row) => [row.date, persistedStateKey(row)]),
    );
    const changed = computed.allStates.filter(
      (state) =>
        existingKey.get(state.date) !==
        persistedStateKey({ ...state, payload: replayPayload(state) }),
    );
    await deps.repo.upsertDailyStates(member.id, changed, computed.revision, {
      expectedToken,
      firstDate: first.date,
      throughDate: to,
      computedOn: computed.today,
      algorithmVersion: COACHING_ALGORITHM_VERSION,
    });
  }

  /**
   * One proposal path for the overview, preview and decision so the same
   * check-in date always yields the same proposal. Uses the stored program
   * version; earlier accepted targets enter only as `previousTargetKcal`.
   */
  function proposalFor(params: {
    checkInDate: string;
    programRow: CoachingProgramRow;
    allStates: readonly ComputedDayState[];
    checkIns: readonly CoachingCheckInRow[];
  }) {
    return buildCheckInProposal({
      checkInDate: params.checkInDate,
      program: toProgramConfig(params.programRow),
      seriesUpToCheckIn: params.allStates.filter(
        (s) => s.date <= params.checkInDate,
      ),
      previousTargetKcal: findPreviousTargetKcal(
        params.programRow,
        params.checkIns,
        params.checkInDate,
      ),
    });
  }

  function programRowOn(
    programs: readonly CoachingProgramRow[],
    date: string,
  ): CoachingProgramRow | null {
    return (
      programs.find(
        (p) =>
          p.effectiveFrom <= date &&
          (p.effectiveTo == null || p.effectiveTo >= date),
      ) ?? null
    );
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
      const [healthConnected] = await Promise.all([
        deps.isHealthConnected(member.id),
        deps.requireHealthAccess(actor, member.id, "read"),
      ]);

      const asOf = getNow();
      const today = householdLocalDate(asOf);
      const asOfDate = input.asOfDate ?? today;
      const from = shiftPlainDate(asOfDate, -(input.rangeDays - 1));

      // Fast path: serve persisted CoachingDailyState directly without running
      // live Diary/Health replay when the member's replay state is clean through `asOfDate`.
      let computed: {
        today: string;
        nutritionStale: boolean;
        allStates: ComputedDayState[];
        requestedStates: ComputedDayState[];
        rawPrograms: readonly CoachingProgramRow[];
        programs: readonly CoachingProgramRow[];
        checkIns: readonly CoachingCheckInRow[];
        historySummary: CoachingHistorySummaryOut;
      } | null = null;

      let priorReplayToken: string | null = null;
      if (deps.repo.getReplayState) {
        const [replayState, revision, hasPending] = await Promise.all([
          deps.repo.getReplayState(member.id),
          deps.repo.getReplayRevision(member.id),
          deps.repo.hasPendingCoachingInputs
            ? deps.repo.hasPendingCoachingInputs(member.id, asOf)
            : Promise.resolve(false),
        ]);
        priorReplayToken = replayState?.writeToken ?? null;
        const [storedRevision, computedOn] =
          replayState?.lastComputedRevision?.split("|") ?? [];
        const fresh =
          !hasPending &&
          replayState != null &&
          replayState.algorithmVersion === COACHING_ALGORITHM_VERSION &&
          replayState.computedThroughDate != null &&
          replayState.computedThroughDate >= asOfDate &&
          (replayState.earliestDirtyDate == null ||
            replayState.earliestDirtyDate > asOfDate) &&
          // A day open at computation may have closed since the snapshot.
          (computedOn === today ||
            (computedOn != null && asOfDate < computedOn)) &&
          revision != null &&
          storedRevision === revision;
        if (fresh) {
          const [rawPrograms, checkIns, historySummary, storedRows] =
            await Promise.all([
              deps.repo.listPrograms(member.id),
              deps.repo.listCheckIns(member.id),
              deps.repo.getHistorySummary(member.id),
              deps.repo.listDailyStates(member.id, "0001-01-01", asOfDate),
            ]);
          const hydrated = storedRows
            .map(dailyStateFromRow)
            .filter((s): s is ComputedDayState => s !== null);
          if (hydrated.length === storedRows.length && hydrated.length > 0) {
            const programs = targetTimeline(rawPrograms, checkIns);
            const storedByDate = new Map(hydrated.map((s) => [s.date, s]));
            const firstStoredDate = hydrated[0]!.date;
            if (from >= firstStoredDate) {
              const requestedStates = hydrated.filter(
                (s) => s.date >= from && s.date <= asOfDate,
              );
              const expectedDays = plainDateDaysBetween(from, asOfDate) + 1;
              if (
                requestedStates.length === expectedDays &&
                storedByDate.has(asOfDate)
              ) {
                computed = {
                  today,
                  nutritionStale: false,
                  allStates: hydrated,
                  requestedStates,
                  rawPrograms,
                  programs,
                  checkIns,
                  historySummary,
                };
              }
            }
          }
        }
      }

      if (!computed) {
        const replayed = await replay({
          member,
          requestedFrom: from,
          toDate: asOfDate,
        });
        computed = replayed;
        if (!replayed.nutritionStale && deps.repo.getReplayState) {
          try {
            await persistSnapshot(member, replayed, asOfDate, priorReplayToken);
          } catch {
            // SILENT: best-effort persistence; next read or derived drain retries.
          }
        }
      }
      const recentCheckIns = computed.checkIns.slice(0, 12);

      const activeProgramRow = programRowOn(computed.programs, asOfDate);

      const latestState =
        computed.requestedStates[computed.requestedStates.length - 1] ?? null;

      let pendingCheckIn = null;
      let uncertainDays = computed.allStates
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

      if (activeProgramRow && !computed.nutritionStale) {
        const dueDate = mostRecentCheckInDate(
          asOfDate,
          activeProgramRow.checkInWeekday,
        );
        const alreadyDecided = computed.checkIns.some(
          (c) => c.checkInDate === dueDate && c.status !== "proposed",
        );
        const dueProgramRow = programRowOn(computed.rawPrograms, dueDate);
        if (
          !alreadyDecided &&
          dueProgramRow &&
          dueDate >= activeProgramRow.effectiveFrom
        ) {
          const proposal = proposalFor({
            checkInDate: dueDate,
            programRow: dueProgramRow,
            allStates: computed.allStates,
            checkIns: computed.checkIns,
          });
          pendingCheckIn = proposal;
          uncertainDays = proposal.uncertainDays;
        }
      }

      const diagnostics = summarizeCoachingDiagnostics({
        states: computed.allStates,
        asOfToday: computed.today,
        program: activeProgramRow ? toProgramConfig(activeProgramRow) : null,
      });

      const todayWeekday = plainDateDayOfWeek(asOfDate);
      const todayTarget =
        activeProgramRow?.activeMacroTargets?.byDay[todayWeekday] ?? null;

      const overview = {
        member: {
          id: member.shortcode,
          name: member.name,
          isOwner: member.isOwner,
        },
        asOfDate,
        algorithmVersion: COACHING_ALGORITHM_VERSION,
        ...(computed.nutritionStale ? { nutritionStale: true } : {}),
        program: activeProgramRow
          ? toProgramOut(member.shortcode, activeProgramRow)
          : null,
        todayTarget,
        latestState: latestState ? toDailyStateOut(latestState, true) : null,
        series: computed.requestedStates.map((s) => toDailyStateOut(s, true)),
        ...diagnostics,
        pendingCheckIn,
        recentCheckIns: recentCheckIns.map((c) =>
          toCheckInOut(member.shortcode, c),
        ),
        uncertainDays: computed.nutritionStale ? [] : uncertainDays,
        historySummary: computed.historySummary,
        disclaimer: COACHING_DISCLAIMER,
      };
      const replaySummary = summarizeReplay(overview.series);
      return {
        ...overview,
        replaySummary,
        readiness: evaluateReadiness(overview, replaySummary, healthConnected),
      };
    },

    async getProgram(
      actor: ActorContext,
      input: GetCoachingProgramInput,
    ): Promise<GetCoachingProgramOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      await deps.requireHealthAccess(actor, member.id, "read");

      const [rawPrograms, checkIns] = await Promise.all([
        deps.repo.listPrograms(member.id),
        deps.repo.listCheckIns(member.id),
      ]);
      const programs = targetTimeline(rawPrograms, checkIns);
      const active = programRowOn(programs, getToday());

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
      const [rawPrograms, checkIns] = await Promise.all([
        deps.repo.listPrograms(member.id),
        deps.repo.listCheckIns(member.id),
      ]);
      const existingPrograms = targetTimeline(rawPrograms, checkIns);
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

      // Replay without mutating accepted check-in decisions. The member's
      // current intake policy applies to every past day, so moving or
      // clearing the switch can change any day with overlapping inputs.
      const earliestImport = (await deps.repo.getHistorySummary(member.id))
        .earliestDate;
      const recomputeFrom =
        effectiveFrom <= today &&
        earliestImport &&
        earliestImport < effectiveFrom
          ? earliestImport
          : effectiveFrom;
      const recomputedDays = await persistReplay(member, recomputeFrom);

      return {
        program: toProgramOut(member.shortcode, saved),
        recomputedDays,
      };
    },

    async listDayReviews(
      actor: ActorContext,
      input: ListCoachingDayReviewsInput,
    ): Promise<ListCoachingDayReviewsOut> {
      const member = await deps.repo.resolveMember(actor, input.memberId);
      await deps.requireHealthAccess(actor, member.id, "read");

      const computed = await replay({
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
        note: input.note,
        reviewedByUserId: actor.userId,
        reviewedAt: getNow(),
      });

      return {
        review: toDayReviewOut(member.shortcode, saved),
        recomputedDays: await persistReplay(member, input.date),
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
      if (cleared) recomputedDays = await persistReplay(member, input.date);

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
      const latestProgram = programRowOn(programs, today);
      const checkInDate =
        input.checkInDate ??
        (latestProgram
          ? mostRecentCheckInDate(today, latestProgram.checkInWeekday)
          : today);

      const programRowForDate = programRowOn(programs, checkInDate);
      if (!programRowForDate) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Configure a coaching program before previewing a check-in.",
        );
      }

      // Strictly causal: compute ONLY up to `checkInDate` (no lookahead!)
      const computed = await replay({
        member,
        requestedFrom: shiftPlainDate(checkInDate, -13),
        toDate: checkInDate,
      });
      const existingDecision =
        computed.checkIns.find((c) => c.checkInDate === checkInDate) ?? null;
      if (computed.nutritionStale) throw staleCoachingNutrition();
      const liveProposal = proposalFor({
        checkInDate,
        programRow: programRowForDate,
        allStates: computed.allStates,
        checkIns: computed.checkIns,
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
        previewFingerprint: await sha256Hex(
          canonicalJson([
            programRowForDate.id,
            programRowForDate.updatedAt.toISOString(),
            checkInDate,
            liveProposal,
          ]),
        ),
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
      const programRow = programRowOn(programs, input.checkInDate);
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

      const computed = await replay({
        member,
        requestedFrom: shiftPlainDate(input.checkInDate, -13),
        toDate: input.checkInDate,
      });
      if (computed.nutritionStale) throw staleCoachingNutrition();
      const proposal = proposalFor({
        checkInDate: input.checkInDate,
        programRow,
        allStates: computed.allStates,
        checkIns: computed.checkIns,
      });
      if (
        input.expectedPreviewFingerprint !== undefined &&
        input.expectedPreviewFingerprint !==
          (await sha256Hex(
            canonicalJson([
              programRow.id,
              programRow.updatedAt.toISOString(),
              input.checkInDate,
              proposal,
            ]),
          ))
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "This check-in proposal changed. Refresh the preview before deciding.",
        );
      }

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

      const saved = await deps.repo.upsertCheckIn(
        {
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
        },
        computed.revision,
      );
      // An accepted target can seed later days' expenditure prior.
      await persistReplay(member, input.checkInDate);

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
      const to =
        input.to ??
        (input.from != null && input.from > today ? input.from : today);
      const [historySummary, evidenceStart] =
        input.from == null
          ? await Promise.all([
              deps.repo.getHistorySummary(member.id),
              deps.getEvidenceStart?.(member.id) ?? Promise.resolve(null),
            ])
          : [null, null];
      const evidenceFrom = [historySummary?.earliestDate, evidenceStart]
        .filter((date): date is string => date != null && date <= to)
        .sort()[0];
      const from = input.from ?? evidenceFrom ?? shiftPlainDate(to, -29);

      const recomputedDays = await persistReplay(member, from, {
        forceDiaryFrom: from,
        to,
      });

      return {
        memberId: member.shortcode,
        algorithmVersion: COACHING_ALGORITHM_VERSION,
        from,
        to,
        recomputedDays,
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

      const computed = await replay({
        member,
        requestedFrom: from,
        toDate: to,
      });
      const recentCheckIns = computed.checkIns.slice(0, 8);
      const historySummary = computed.historySummary;
      const activeProgram = programRowOn(computed.programs, to);
      const latest =
        computed.requestedStates[computed.requestedStates.length - 1] ?? null;
      const diagnostics = summarizeCoachingDiagnostics({
        states: computed.allStates,
        asOfToday: computed.today,
        program: activeProgram ? toProgramConfig(activeProgram) : null,
      });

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
        // Agents read the latest breakdown; one per day would bloat the result.
        dailyStates: computed.requestedStates.map((s) => ({
          ...toDailyStateOut(s, input.includeBenchmarks),
          updateBreakdown: undefined,
        })),
        expenditureStatus: diagnostics.expenditureStatus,
        lastExpenditureUpdateDate: diagnostics.lastExpenditureUpdateDate,
        resumeCriteria: diagnostics.resumeCriteria,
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
      const classifyAndCommit = async (
        repo: CoachingRepository,
      ): Promise<CoachingHistoryBatchReceiptOut> => {
        const existingBatch = await repo.getHistoryBatch(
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
        const existingRows = await repo.findHistoryByIdentities(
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
          const rank =
            record.sourcePrecedenceRank ?? input.sourcePrecedenceRank;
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

        await repo.commitHistoryUpsertBatch({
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

        return {
          memberId: member.shortcode,
          batchKey: input.batchKey,
          source: input.source,
          dryRun: false,
          replayed: false,
          counts,
          affectedFrom,
          affectedTo,
          recomputedDays: 0,
        };
      };
      const receipt =
        !input.dryRun && deps.repo.withHistoryBatchLock
          ? await deps.repo.withHistoryBatchLock(member.id, classifyAndCommit)
          : await classifyAndCommit(deps.repo);
      if (
        !input.recompute ||
        receipt.replayed ||
        receipt.dryRun ||
        !receipt.affectedFrom
      )
        return receipt;
      const recomputedDays = await persistReplay(member, receipt.affectedFrom);
      await deps.repo.updateHistoryBatchRecomputedDays(
        member.id,
        input.batchKey,
        recomputedDays,
      );
      return { ...receipt, recomputedDays };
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

      const classifyAndCommit = async (
        repo: CoachingRepository,
      ): Promise<CoachingHistoryBatchReceiptOut> => {
        const existingBatch = await repo.getHistoryBatch(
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
          const rows = await repo.findHistoryByIdentities(
            member.id,
            input.source,
            input.targets.keys,
          );
          liveTargets = rows.filter((r) => r.deletedAt == null);
        } else {
          liveTargets = await repo.listLiveHistoryForDeleteRange(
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
          if (affectedTo == null || row.date > affectedTo)
            affectedTo = row.date;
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

        await repo.commitHistoryDeleteBatch({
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

        return {
          memberId: member.shortcode,
          batchKey: input.batchKey,
          source: input.source,
          dryRun: false,
          replayed: false,
          counts,
          affectedFrom,
          affectedTo,
          recomputedDays: 0,
        };
      };
      const receipt =
        !input.dryRun && deps.repo.withHistoryBatchLock
          ? await deps.repo.withHistoryBatchLock(member.id, classifyAndCommit)
          : await classifyAndCommit(deps.repo);
      if (
        !input.recompute ||
        receipt.replayed ||
        receipt.dryRun ||
        !receipt.affectedFrom
      )
        return receipt;
      const recomputedDays = await persistReplay(member, receipt.affectedFrom);
      await deps.repo.updateHistoryBatchRecomputedDays(
        member.id,
        input.batchKey,
        recomputedDays,
      );
      return { ...receipt, recomputedDays };
    },

    /** Recompute and persist `CoachingDailyState` for a member off the request path. */
    async refreshMemberState(
      member: ResolvedCoachingMember,
      from?: string,
    ): Promise<number> {
      const today = getToday();
      return persistReplay(member, from ?? today, {
        to: today,
        persistAll: true,
      });
    },
  };
}

export async function refreshDirtyCoachingMembers(
  db: Database,
  usdaClient: UsdaFoodBatchPort,
): Promise<number> {
  const dirtyMembers = await listDirtyCoachingMembers(
    db,
    householdLocalDate(new Date()),
  );
  if (dirtyMembers.length === 0) return 0;
  const service = createDefaultCoachingService(db, usdaClient);
  let refreshed = 0;
  for (const member of dirtyMembers) {
    refreshed += await service.refreshMemberState(member);
  }
  return refreshed;
}

export function createDefaultCoachingService(
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  options: { now?: () => Date; usdaRelease?: string } = {},
) {
  return createCoachingService({
    repo: createPostgresCoachingRepository(db),
    getHealthWeights: (memberId, from, to) =>
      getHealthWeights(db, memberId, from, to),
    requireHealthAccess: (actor, memberId, scope) =>
      requireHealthAccess(db, actor, memberId, scope),
    isHealthConnected: (memberId) => isHealthConnected(db, memberId),
    now: options.now,
    getNutritionRange: (from, to, hydration) =>
      getNutritionRange(db, usdaClient, from, to, hydration),
    getDiaryDayStamps: (memberId, from, to) =>
      getDiaryDayStamps(
        db,
        memberId,
        from,
        to,
        options.usdaRelease ?? getUsdaReleaseEnv()?.USDA_ACTIVE_RELEASE,
      ),
    getEvidenceStart: (memberId) =>
      getDiaryAndWeightEvidenceStart(db, memberId),
  });
}
