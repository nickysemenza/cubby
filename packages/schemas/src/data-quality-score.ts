import {
  dataQualityBlankReasonLabel,
  dataQualityScoreBandFloor,
  type DataQualityBlankReason,
  type DataQualityScoreBand,
  type DataQualityStatus,
} from "./data-quality-shape";

/** One applicable-or-not check of one record, as TS and SQL both read it. */
export type QualityTerm = {
  /** Optional check key; used when `requiredPassCheck` gates a 100 score. */
  check?: string;
  /** False for defects and unscored diagnostics, which never pad the denominator. */
  assessed: boolean;
  defect: boolean;
  /** Weight in the score denominator: 3 (essential), 2 (core), 1 (polish), 0 (defect/unscored). */
  weight?: number;
  /** True when an open gap on this assessed check halves the record's score. */
  essential?: boolean;
  /** True on terms of system types whose declared checks are all problem checks. */
  problemOnly?: boolean;
  /** True on terms of entities (such as `run`) that require a verified-result check to pass for 100. */
  requiresVerifiedResult?: boolean;
  /** True on the check that verifies a saved result (e.g. `run_target_outcomes`). */
  verifiedResult?: boolean;
  /** True when an unassessed record is waiting to finish (e.g. an unfinished `imageJob`). */
  waitingWhenUnassessed?: boolean;
  state: "not_applicable" | "satisfied" | "gap" | "excepted";
};

/**
 * Entity-level scoring mode shared by TS (`qualityStatusOf` / `qualityCompleteness`)
 * and SQL (`stored-sql.ts` / `sql.ts` / `cohorts.ts`).
 */
export type QualityScoringOptions = {
  /** True for system types whose declared checks are all weight-0 problem checks. */
  problemOnly?: boolean;
  /** Check key that must be satisfied for the record to score 100 (e.g. `run_target_outcomes`). */
  requiredPassCheck?: string;
  /** True when having no applicable check yet means the record is waiting to finish (e.g. `imageJob`). */
  waitingWhenUnassessed?: boolean;
  /**
   * Authoritative blank reason from record lifecycle state (for example a
   * failed, stalled, waiting, or needs-review Run) when `score` is null and no
   * open defect check already explains it.
   */
  unscoredBlankReason?: DataQualityBlankReason;
};

export type RunBlankStateInput = {
  status: string;
  stalled?: boolean;
  savedCount?: number | null;
  totalCount?: number | null;
};

const RUN_FAILED_STATUSES = new Set(["failed", "dispatch_failed"]);
const RUN_WAITING_STATUSES = new Set([
  "queued",
  "running",
  "waiting",
  "paused",
  "paused_auth",
  "paused_offline",
  "needs_review",
]);

/** Single-owner Run lifecycle blank reason shared by list, detail, breakdown, and clients. */
export function runBlankReasonOf(
  input: Pick<RunBlankStateInput, "status" | "stalled">,
): DataQualityBlankReason {
  if (
    RUN_FAILED_STATUSES.has(input.status) ||
    (input.status === "running" && input.stalled === true)
  ) {
    return "failed";
  }
  if (RUN_WAITING_STATUSES.has(input.status)) {
    return "waiting";
  }
  return "not_checked";
}

function runBlankStateLabel(
  input: Pick<RunBlankStateInput, "status" | "stalled">,
  blankReason: DataQualityBlankReason,
): string {
  if (input.status === "running" && input.stalled) return "Stalled";
  if (RUN_FAILED_STATUSES.has(input.status)) return "Failed";
  if (input.status === "needs_review") return "Needs review";
  if (
    input.status === "paused" ||
    input.status === "paused_auth" ||
    input.status === "paused_offline"
  ) {
    return "Paused";
  }
  if (input.status === "cancelled") return "Cancelled";
  if (
    input.status === "running" ||
    input.status === "queued" ||
    input.status === "waiting"
  ) {
    return "Waiting";
  }
  return dataQualityBlankReasonLabel[blankReason];
}

/** Server-computed state + saved progress phrase for an unscored Run (excluding unresolved/needs-member items from saved). */
export function runBlankSummaryOf(
  input: RunBlankStateInput,
  blankReason: DataQualityBlankReason,
): string {
  const stateLabel = runBlankStateLabel(input, blankReason);
  const saved = input.savedCount ?? null;
  const total = input.totalCount ?? null;
  if (saved !== null && total !== null && total > 0) {
    return `${stateLabel} · ${saved} of ${total} saved`;
  }
  if (saved !== null && saved > 0) {
    return `${stateLabel} · ${saved} saved`;
  }
  return stateLabel;
}

function resolveScoringMode(
  terms: readonly QualityTerm[],
  options?: QualityScoringOptions,
) {
  const problemOnly =
    options?.problemOnly ?? terms.some((term) => term.problemOnly === true);
  const requiredPassCheck = options?.requiredPassCheck;
  const needsVerifiedResult =
    requiredPassCheck !== undefined ||
    (options === undefined &&
      terms.some((term) => term.requiresVerifiedResult === true));
  const verifiedResultPassed = !needsVerifiedResult
    ? true
    : requiredPassCheck !== undefined
      ? terms.some(
          (term) =>
            term.check === requiredPassCheck && term.state === "satisfied",
        )
      : terms.some(
          (term) => term.verifiedResult === true && term.state === "satisfied",
        );
  const waitingWhenUnassessed =
    options?.waitingWhenUnassessed ??
    terms.some((term) => term.waitingWhenUnassessed === true);
  return {
    problemOnly,
    needsVerifiedResult,
    verifiedResultPassed,
    waitingWhenUnassessed,
  };
}

/**
 * The one status rule; `statusFromStates` in the web repo's `data-quality/sql.ts`
 * spells it in SQL. A defect outranks a gap.
 * - Ordinary records: complete iff at least one assessed check applies and none are open or waived.
 * - Problem-only system types: complete iff at least one problem check applies and all pass with no waivers.
 * - Result-verified types (`run`): complete only when the result-verification check passes with no open problems or waivers.
 */
export const qualityStatusOf = (
  terms: readonly QualityTerm[],
  options?: QualityScoringOptions,
): DataQualityStatus => {
  const applicable = terms.filter((term) => term.state !== "not_applicable");
  const gaps = applicable.filter((term) => term.state === "gap");
  if (gaps.some((term) => term.defect)) return "defect";
  if (gaps.length > 0) return "needs_data";
  const { problemOnly, needsVerifiedResult, verifiedResultPassed } =
    resolveScoringMode(terms, options);
  if (problemOnly) {
    if (needsVerifiedResult && !verifiedResultPassed) return "not_assessed";
    if (!applicable.some((term) => term.defect)) return "not_assessed";
    return applicable.some((term) => term.state === "excepted")
      ? "complete_with_exceptions"
      : "complete";
  }
  if (!applicable.some((term) => term.assessed)) return "not_assessed";
  return applicable.some((term) => term.state === "excepted")
    ? "complete_with_exceptions"
    : "complete";
};

/**
 * Why a record's numeric score is blank (`null`). Returns `null` whenever a
 * numeric score is present.
 */
export function qualityBlankReason(
  terms: readonly QualityTerm[],
  score: number | null,
  options?: QualityScoringOptions,
): DataQualityBlankReason | null {
  if (score !== null) return null;
  const applicable = terms.filter((term) => term.state !== "not_applicable");
  if (applicable.some((term) => term.defect && term.state === "gap")) {
    return "failed";
  }
  if (options?.unscoredBlankReason) {
    return options.unscoredBlankReason;
  }
  const { needsVerifiedResult, verifiedResultPassed, waitingWhenUnassessed } =
    resolveScoringMode(terms, options);
  if (needsVerifiedResult && !verifiedResultPassed) {
    return "not_checked";
  }
  if (
    applicable.some(
      (term) => (term.assessed || term.defect) && term.state === "excepted",
    )
  ) {
    return "all_exempt";
  }
  if (waitingWhenUnassessed) {
    return "waiting";
  }
  return "nothing_to_check";
}

/**
 * Aggregate counts and tiered weighted score (ADR 0039 + Checklists overhaul).
 * - Ordinary records: defects carry weight 0 so passing defects never pad the
 *   score; waived defects still count in `exempt` so any active waiver caps
 *   the score at 99.
 * - Problem-only system types: score 100 when every applicable check passes
 *   with zero open problems and zero waivers (and, for `run`, when the result
 *   verification check passed); otherwise blank (`null`) with `blankReason`.
 */
export function qualityCompleteness(
  terms: readonly QualityTerm[],
  options?: QualityScoringOptions,
) {
  let passed = 0;
  let missing = 0;
  let exempt = 0;
  let passedDefects = 0;
  let missingDefects = 0;
  let earnedWeight = 0;
  let totalWeight = 0;
  let essentialGap = false;
  let defectGap = false;
  for (const term of terms) {
    if (term.state === "not_applicable") continue;
    if (term.state === "excepted") {
      if (term.assessed || term.defect) exempt++;
      continue;
    }
    if (term.defect) {
      if (term.state === "gap") {
        defectGap = true;
        missingDefects++;
      } else if (term.state === "satisfied") {
        passedDefects++;
      }
    }
    if (!term.assessed) continue;
    const weight = term.weight ?? (term.essential ? 3 : 1);
    if (weight <= 0) continue;
    if (term.state === "satisfied") {
      passed++;
      earnedWeight += weight;
      totalWeight += weight;
    } else if (term.state === "gap") {
      missing++;
      totalWeight += weight;
      if (term.essential || weight === 3) essentialGap = true;
    }
  }
  const { problemOnly, verifiedResultPassed } = resolveScoringMode(
    terms,
    options,
  );
  if (problemOnly && totalWeight === 0) {
    const score =
      !defectGap && exempt === 0 && passedDefects > 0 && verifiedResultPassed
        ? 100
        : null;
    return {
      passed: passedDefects,
      missing: missingDefects,
      exempt,
      earnedWeight: 0,
      totalWeight: 0,
      halved: false,
      score,
      blankReason: qualityBlankReason(terms, score, options),
    };
  }
  const score = completenessScore(
    earnedWeight,
    totalWeight - earnedWeight,
    essentialGap,
    exempt > 0 || defectGap,
  );
  return {
    passed,
    missing,
    exempt,
    earnedWeight,
    totalWeight,
    halved: essentialGap,
    score,
    blankReason: qualityBlankReason(terms, score, options),
  };
}

/**
 * Exact integer 0..100 from earned and missing weight (ADR 0039).
 * 100 is reserved for a closed denominator with zero waivers and zero defects;
 * an open essential gap halves the raw percentage once before rounding.
 */
export function completenessScore(
  earned: number,
  missing: number,
  essentialGap = false,
  capped = false,
): number | null {
  const counted = earned + missing;
  if (counted === 0) return null;
  if (missing === 0) return capped ? 99 : 100;
  const scale = essentialGap ? 50 : 100;
  return Math.min(99, Math.round((scale * earned) / counted));
}

/** The one band rule; `scoreBandCondition` in the web repo spells it in SQL. */
export function qualityScoreBand(
  status: DataQualityStatus,
  score: number | null,
): DataQualityScoreBand | null {
  if (status === "defect") return "defect";
  if (score === null) return null;
  if (score >= dataQualityScoreBandFloor.complete) return "complete";
  if (score >= dataQualityScoreBandFloor.partial) return "partial";
  return "low";
}
