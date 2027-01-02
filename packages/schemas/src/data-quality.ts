import { z } from "zod";
import {
  dataExceptionReason,
  type DataExceptionReason,
} from "./data-quality-shape";
import {
  type DataCheck,
  dataCheck,
  dataCheckAssessed,
  dataCheckEssential,
  dataCheckKind,
  dataChecksByEntity,
  dataQualityExceptionEntities,
  scoredEntities,
  type QualityEntity,
} from "./generated/data-quality-checks.gen";
import type { QualityScoringOptions } from "./data-quality-score";
import { anyShortcodeSchema, runShortcode } from "./identifier-fields";
import { nonEmptyTuple } from "./identifiers";

export {
  dataCheck,
  dataCheckEntity,
  dataCheckFacet,
  dataCheckKind,
  dataCheckLabel,
  dataCheckPresentation,
  dataCheckMessage,
  dataChecksByEntity,
  dataCheckAssessed,
  dataCheckEssential,
  dataCheckTier,
  dataCheckWeight,
  dataCheckExemptible,
  dataQualityExceptionEntities,
  dataQualityFacets,
  relatedDataQualityEntities,
  qualityEntities,
  scoredEntities,
  type DataCheck,
  type DataCheckOf,
  type QualityEntity,
  type ScoredEntity,
} from "./generated/data-quality-checks.gen";
export {
  completenessScore,
  qualityBlankReason,
  qualityCompleteness,
  qualityScoreBand,
  qualityStatusOf,
  runBlankReasonOf,
  runBlankSummaryOf,
  type QualityScoringOptions,
  type QualityTerm,
} from "./data-quality-score";
export {
  dataExceptionReasonLabel,
  dataQuality,
  dataQualityBlankReasonLabel,
  dataQualityException,
  dataQualityGap,
  dataQualityScoreBand,
  dataQualityScoreBandFloor,
  dataQualityStatus,
  type DataExceptionReason,
  type DataQualityBlankReason,
  type DataQualityScoreBand,
  type DataQuality,
  type DataQualityException,
  type DataQualityGap,
  type DataQualityStatus,
} from "./data-quality-shape";

type ExceptionEntityMap = typeof dataQualityExceptionEntities;
/** Entities whose declaration enables `DataException` records (ADR 0006). */
export type DataExceptionEntity = {
  [E in keyof ExceptionEntityMap]: ExceptionEntityMap[E] extends true
    ? E
    : never;
}[keyof ExceptionEntityMap];

const dataExceptionEntities = nonEmptyTuple(
  scoredEntities.filter((entity): entity is DataExceptionEntity =>
    Boolean(dataQualityExceptionEntities[entity]),
  ),
);
export const dataExceptionEntity = z.enum(dataExceptionEntities);

/** One `DataException` row as the read path carries it. */
export const dataException = z.object({
  check: dataCheck,
  reason: dataExceptionReason,
  recordedAt: z.iso.datetime().optional(),
  note: z.string().trim().min(1),
});

export const isDefectDataCheck = (check: DataCheck): boolean =>
  dataCheckKind[check] === "defect";

/** The check that proves Cubby verified a Run's saved result against live records. */
const RUN_VERIFIED_RESULT_CHECK: DataCheck = "run_target_outcomes";

/** True for system types whose declared checks are all weight-0 problem checks. */
export const isProblemOnlyEntity = (entity: QualityEntity): boolean =>
  !dataChecksByEntity[entity].options.some((check) => dataCheckAssessed[check]);

/** Single-owner entity scoring options shared by TS, SQL, hydration, and System Quality. */
export const qualityScoringOptionsFor = (
  entity: QualityEntity,
): QualityScoringOptions => {
  if (entity === "run") {
    return {
      problemOnly: true,
      requiredPassCheck: RUN_VERIFIED_RESULT_CHECK,
    };
  }
  if (entity === "imageJob") {
    return {
      problemOnly: true,
      waitingWhenUnassessed: true,
    };
  }
  return isProblemOnlyEntity(entity) ? { problemOnly: true } : {};
};

export const setDataExceptionInput = z.object({
  entityId: anyShortcodeSchema(dataExceptionEntities),
  check: dataCheck,
  reason: dataExceptionReason,
  note: z.string().trim().min(1, "Exception note must not be blank"),
  run: runShortcode.optional(),
  checkedAt: z.iso.datetime().optional(),
});
export type SetDataExceptionInput = z.infer<typeof setDataExceptionInput>;

export const clearDataExceptionInput = z.object({
  entityId: anyShortcodeSchema(dataExceptionEntities),
  check: dataCheck,
});
export type ClearDataExceptionInput = z.infer<typeof clearDataExceptionInput>;

export const researchWaitReasons = [
  "research_unresolvable",
] as const satisfies readonly DataExceptionReason[];

export const isResearchWaitReason = (reason: string) =>
  researchWaitReasons.some((candidate) => candidate === reason);

export const researchDuplicateReason = "research_duplicate_pending";
// A source being unavailable cannot establish that a fact was never issued.
// Email is exceptional because its writer requires provider-confirmed deletion.
export const waitingQualityReasons = [
  ...researchWaitReasons,
  researchDuplicateReason,
  "unavailable",
] as const satisfies readonly DataExceptionReason[];
export const isWaitingQualityReason = (reason: string, check: string) =>
  check !== "email_original_missing" &&
  waitingQualityReasons.some((candidate) => candidate === reason);

/** Record badges and the full breakdown use the same active evidence. */
export function qualityCheckStateLabel(
  check: DataCheck,
  state: "gap" | "excepted" | "satisfied" | "not_applicable",
  reason?: DataExceptionReason,
) {
  if (state === "gap") {
    if (reason && isWaitingQualityReason(reason, check))
      return "Waiting for evidence";
    return dataCheckKind[check] === "defect" ? "Problem" : "Missing data";
  }
  if (state === "not_applicable") return "Not applicable";
  if (state === "satisfied") return "Satisfied";
  if (reason === "not_issued") return "Confirmed absent";
  if (reason === "not_applicable") return "Not applicable";
  return "Accepted exception";
}

export const QUALITY_TIER_GROUPS = [
  {
    tier: "essential",
    weight: 3,
    title: "Essential · 3× weight · halves score if open",
  },
  { tier: "core", weight: 2, title: "Core · 2× weight" },
  { tier: "polish", weight: 1, title: "Polish · 1× weight" },
] as const;

type QualityTier = (typeof QUALITY_TIER_GROUPS)[number]["tier"];

export function qualityCheckTierOf(check: {
  tier?: string | null;
  weight: number;
  check?: string;
}): QualityTier | null {
  if (
    check.tier === "essential" ||
    check.tier === "core" ||
    check.tier === "polish"
  ) {
    return check.tier;
  }
  if (check.weight === 3) return "essential";
  if (check.weight === 2) return "core";
  if (check.weight === 1) return "polish";
  if (check.check) {
    const parsed = dataCheck.safeParse(check.check);
    if (parsed.success && dataCheckEssential[parsed.data]) return "essential";
  }
  return null;
}

export function isQualityScoreHalved(
  breakdown: { scoreHalved?: boolean | null },
  openEssentialCount: number,
): boolean {
  return breakdown.scoreHalved === true || openEssentialCount > 0;
}

export function isQualityScoreCapped(
  breakdown: {
    scoreCap?: number | null;
    status: string;
    score: number | null;
  },
  isHalved: boolean,
  openDefectCount: number,
): boolean {
  return (
    !isHalved &&
    openDefectCount === 0 &&
    (breakdown.scoreCap === 99 ||
      (breakdown.status === "complete_with_exceptions" &&
        breakdown.score === 99))
  );
}
