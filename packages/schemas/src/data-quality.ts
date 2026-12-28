import { z } from "zod";
import {
  dataExceptionReason,
  type DataExceptionReason,
} from "./data-quality-shape";
import {
  type DataCheck,
  dataCheck,
  dataCheckKind,
  dataQualityExceptionEntities,
  scoredEntities,
} from "./generated/data-quality-checks.gen";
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
  scoredEntities,
  type DataCheck,
  type DataCheckOf,
  type ScoredEntity,
} from "./generated/data-quality-checks.gen";
export {
  completenessScore,
  qualityCompleteness,
  qualityScoreBand,
  qualityStatusOf,
  type QualityTerm,
} from "./data-quality-score";
export {
  dataExceptionReasonLabel,
  dataQuality,
  dataQualityException,
  dataQualityGap,
  dataQualityScoreBand,
  dataQualityScoreBandFloor,
  dataQualityStatus,
  type DataExceptionReason,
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
  "research_no_public_source",
  "research_not_identifiable",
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
  "history_expired",
  "insufficient_detail",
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
