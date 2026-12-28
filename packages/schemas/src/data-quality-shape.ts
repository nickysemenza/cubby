import { z } from "zod";
import {
  dataQualityCheckKind,
  dataQualityFacetName,
} from "./data-quality-facets";

/**
 * The read shape of `dataQuality`, spelled without the generated check
 * registry so an entity declaration (which may not reach `generated/`) can
 * embed another entity's output that carries it. `check` and `targetType`
 * are plain strings here; `@cubby/schemas/data-quality` composes the typed
 * input schemas (filters, exceptions) from the generated enums.
 */
/**
 * `not_assessed`: no applicable check holds a gap and none counts toward
 * suggestion. `complete_with_exceptions`: no unresolved gap, but at least one is
 * satisfied only by an accepted exception.
 */
/** Persisted check outcomes; waivers apply only while a check has a gap. */
export const entityQualityCheckState = z.enum([
  "pass",
  "gap",
  "waived",
  "not_applicable",
]);
export type EntityQualityCheckState = z.infer<typeof entityQualityCheckState>;

export const dataQualityStatus = z.enum([
  "complete",
  "complete_with_exceptions",
  "needs_data",
  "defect",
  "not_assessed",
]);
export type DataQualityStatus = z.infer<typeof dataQualityStatus>;

/**
 * The list's score-band filter: an unresolved defect outranks any score, then
 * the numeric completeness score buckets `low` (<60), `partial` (60–99) and
 * `complete` (100). An unassessed record (null score) is in no band.
 */
export const dataQualityScoreBand = z.enum([
  "defect",
  "low",
  "partial",
  "complete",
]);
export type DataQualityScoreBand = z.infer<typeof dataQualityScoreBand>;

export const dataQualityScoreBandLabel = {
  defect: "Problem",
  low: "Low (<60)",
  partial: "Partial (60–99)",
  complete: "Complete (100)",
} as const satisfies Record<DataQualityScoreBand, string>;

/** Lowest score in each non-defect band; `storedScoreBandCondition` spells it in SQL. */
export const dataQualityScoreBandFloor = {
  low: 0,
  partial: 60,
  complete: 100,
} as const;

export const dataExceptionReason = z.enum([
  "not_issued",
  "unavailable",
  "history_expired",
  "not_applicable",
  "insufficient_detail",
  "research_no_public_source",
  "research_not_identifiable",
  "research_duplicate_pending",
  "research_duplicate_distinct",
  "expected_mismatch",
  "confirmed_shared_use",
  "confirmed_tender",
]);
export type DataExceptionReason = z.infer<typeof dataExceptionReason>;

/** The one label vocabulary for the "Accept as…" action on every client. */
export const dataExceptionReasonLabel = {
  not_issued: "Never issued",
  unavailable: "Unavailable",
  history_expired: "History expired",
  not_applicable: "Not applicable",
  insufficient_detail: "Insufficient detail",
  research_no_public_source: "Research found no public source",
  research_not_identifiable: "Research could not identify the record",
  research_duplicate_pending: "Possible duplicate awaiting review",
  research_duplicate_distinct: "Member kept the Products separate",
  expected_mismatch: "Expected mismatch",
  confirmed_shared_use: "Confirmed shared use",
  confirmed_tender: "Confirmed payment method",
} as const satisfies Record<DataExceptionReason, string>;

const dataQualityGapKind = dataQualityCheckKind;

export const dataQualityGap = z.object({
  check: z.string(),
  facet: dataQualityFacetName,
  kind: dataQualityGapKind,
  targetType: z.string(),
  targetId: z.string(),
  message: z.string(),
});
export type DataQualityGap = z.infer<typeof dataQualityGap>;

// Stored exceptions remain target-free because their owning row supplies the
// target. API results make that target explicit for direct and rolled-up data.
export const dataQualityException = z.object({
  check: z.string(),
  reason: dataExceptionReason,
  recordedAt: z.iso.datetime().optional(),
  note: z.string().trim().min(1),
  targetType: z.string(),
  targetId: z.string(),
  state: z.enum(["active", "stale"]),
});
export type DataQualityException = z.infer<typeof dataQualityException>;

const dataQualityFacet = z
  .object({
    name: dataQualityFacetName,
    status: dataQualityStatus,
    gaps: z.array(dataQualityGap),
  })
  .meta({ id: "DataQualityFacet" });

export const qualityCounts = {
  passed: z.int().nonnegative(),
  missing: z.int().nonnegative(),
  exempt: z.int().nonnegative(),
  score: z.int().min(0).max(100).nullable(),
  earnedWeight: z.int().nonnegative().optional(),
  totalWeight: z.int().nonnegative().optional(),
  halved: z.boolean().optional(),
};
export const dataQuality = z.object({
  status: dataQualityStatus,
  ...qualityCounts,
  facets: z.array(dataQualityFacet),
  gaps: z.array(dataQualityGap),
  exceptions: z.array(dataQualityException),
  relatedGaps: z.array(dataQualityGap),
  relatedExceptions: z.array(dataQualityException),
});
export type DataQuality = z.infer<typeof dataQuality>;
