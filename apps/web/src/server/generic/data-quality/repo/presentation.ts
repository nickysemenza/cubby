import {
  type DataCheck,
  dataCheck,
  dataCheckEntity,
  dataException,
  type DataQuality,
  type DataQualityException,
  type DataQualityGap,
  dataCheckFacet,
  dataCheckKind,
  dataCheckMessage,
  dataCheckAssessed,
  dataCheckEssential,
  dataCheckWeight,
  dataCheckExemptible,
  dataQualityFacets,
  dataChecksByEntity,
  qualityScoringOptionsFor,
  type QualityScoringOptions,
  type QualityTerm,
  qualityStatusOf,
  qualityCompleteness,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { z } from "zod";

import {
  isResearchOutcome,
  isWaitingQualityReason,
} from "~/server/generic/data-quality/repo/exception-reasons";

const qualityPresentationRow = z.object({
  shortcode: z.string(),
  checks: z.partialRecord(dataCheck, entityQualityCheckState),
  exceptions: z.array(dataException),
});
type QualityPresentationRow = z.output<typeof qualityPresentationRow>;
type Evaluated = Omit<DataQuality, "relatedGaps" | "relatedExceptions">;
type CheckState = QualityTerm["state"];

/**
 * One term per distinct expected check: a gap unless an active exception
 * covers it. A gap or exception on a check that is not expected is ignored,
 * so unrelated (rolled-up) gaps never touch this record's status.
 */
export const qualityTerms = (
  expectedChecks: readonly DataCheck[],
  unresolvedChecks: readonly DataCheck[],
  activeExceptions: readonly DataCheck[],
): Array<QualityTerm & { check: DataCheck }> => {
  const gaps = new Set(unresolvedChecks);
  const exceptions = new Set(activeExceptions);
  return [...new Set(expectedChecks)].map((check) => {
    const state: CheckState = gaps.has(check)
      ? "gap"
      : exceptions.has(check)
        ? "excepted"
        : "satisfied";
    const scoring = qualityScoringOptionsFor(dataCheckEntity[check]);
    return {
      check,
      assessed: dataCheckAssessed[check],
      defect: dataCheckKind[check] === "defect",
      weight: dataCheckWeight[check],
      essential: dataCheckEssential[check],
      ...(scoring.problemOnly ? { problemOnly: true } : {}),
      ...(scoring.requiredPassCheck
        ? {
            requiresVerifiedResult: true,
            ...(check === scoring.requiredPassCheck
              ? { verifiedResult: true }
              : {}),
          }
        : {}),
      ...(scoring.waitingWhenUnassessed ? { waitingWhenUnassessed: true } : {}),
      state,
    };
  });
};

export const isExpected = (
  row: Pick<QualityPresentationRow, "checks">,
  check: DataCheck,
): boolean =>
  row.checks[check] !== undefined && row.checks[check] !== "not_applicable";

export type EvaluateRowOptions = {
  scoring?: Partial<QualityScoringOptions>;
  blankSummary?: string | null;
};

export const evaluateRow = (
  entity: ScoredEntity,
  row: QualityPresentationRow,
  options?: EvaluateRowOptions,
): Evaluated => {
  const checks = dataChecksByEntity[entity].options;
  const targetId = parseShortcodeFor(entity, row.shortcode);
  const expectedChecks: DataCheck[] = [];
  // A research hold suppresses reclaims without supplying missing evidence.
  const waiting = new Set(
    row.exceptions
      .filter((e) => isWaitingQualityReason(e.reason, e.check))
      .map((e) => e.check),
  );
  const gaps: Array<Omit<DataQualityGap, "check"> & { check: DataCheck }> = [];
  checks.forEach((check) => {
    if (isExpected(row, check)) expectedChecks.push(check);
    if (
      row.checks[check] !== "gap" &&
      !(row.checks[check] === "waived" && waiting.has(check))
    )
      return;
    gaps.push({
      check,
      facet: dataCheckFacet[check],
      kind: dataCheckKind[check],
      targetType: entity,
      targetId,
      message: dataCheckMessage[check],
    });
  });
  const exceptions: DataQualityException[] = row.exceptions.map((exception) => {
    const { check, reason } = exception;
    const state = row.checks[check];
    const bound =
      isResearchOutcome(reason) ||
      isWaitingQualityReason(reason, check) ||
      reason === "not_issued";
    const current =
      !bound ||
      state === "waived" ||
      (reason === "not_issued" && state === "not_applicable");
    return {
      ...exception,
      targetType: entity,
      targetId,
      state: dataCheckExemptible[check] && current ? "active" : "stale",
    };
  });
  // Stored outcomes remain authoritative until publication, including a waiver
  // added or withdrawn since the last pass. Live evaluation carries the same states.
  const activeChecks = checks.filter((check) => row.checks[check] === "waived");
  const terms = qualityTerms(
    expectedChecks,
    gaps.map((gap) => gap.check),
    activeChecks,
  );
  const scoring: QualityScoringOptions = {
    ...qualityScoringOptionsFor(entity),
    ...options?.scoring,
  };
  const completeness = qualityCompleteness(terms, scoring);
  const facets = dataQualityFacets[entity].map((name) => ({
    name,
    status: qualityStatusOf(
      terms.filter((term) => dataCheckFacet[term.check] === name),
      {
        problemOnly: scoring.problemOnly,
        ...(entity === "run" && name === "integrity"
          ? { requiredPassCheck: scoring.requiredPassCheck }
          : {}),
      },
    ),
    gaps: gaps.filter((gap) => gap.facet === name),
  }));
  return {
    status: qualityStatusOf(terms, scoring),
    ...completeness,
    ...(completeness.score === null && options?.blankSummary
      ? { blankSummary: options.blankSummary }
      : {}),
    facets,
    gaps,
    exceptions,
  };
};

const publishedQualityValue = z.object({
  checks: z.record(z.string(), entityQualityCheckState),
});

/**
 * Unassessed quality for a stored publication whose `rulesVersion` no longer
 * matches the current evaluator. Matches SQL's `rulesVersion` gate so old
 * check outcomes can never be promoted to a new `100` before republication.
 */
export function unassessedPublishedQuality(
  entity: ScoredEntity,
  context: DataQuality,
): DataQuality {
  return {
    status: "not_assessed",
    passed: 0,
    missing: 0,
    exempt: 0,
    earnedWeight: 0,
    totalWeight: 0,
    halved: false,
    score: null,
    blankReason: "not_checked",
    blankSummary: null,
    facets: dataQualityFacets[entity].map((name) => ({
      name,
      status: "not_assessed",
      gaps: [],
    })),
    gaps: [],
    exceptions: context.exceptions,
    relatedGaps: context.relatedGaps,
    relatedExceptions: context.relatedExceptions,
  };
}

/** Format this exact publication; do not pair another read's checks with its timestamp. */
export function presentPublishedQuality(
  entity: ScoredEntity,
  shortcode: string,
  value: unknown,
  context: DataQuality,
): DataQuality {
  const snapshot = publishedQualityValue.parse(value);
  const runContextOptions: EvaluateRowOptions | undefined =
    entity === "run" && context.score === null
      ? {
          ...(context.blankReason
            ? { scoring: { unscoredBlankReason: context.blankReason } }
            : {}),
          ...(context.blankSummary
            ? { blankSummary: context.blankSummary }
            : {}),
        }
      : undefined;
  return {
    ...evaluateRow(
      entity,
      {
        shortcode,
        checks: snapshot.checks,
        exceptions: context.exceptions.map((exception) =>
          dataException.parse(exception),
        ),
      },
      runContextOptions,
    ),
    relatedGaps: context.relatedGaps,
    relatedExceptions: context.relatedExceptions,
  };
}
