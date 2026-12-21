import {
  dataQualityScoreBandFloor,
  type DataQualityScoreBand,
  type DataQualityStatus,
} from "./data-quality-shape";

/** One applicable-or-not check of one record, as TS and SQL both read it. */
export type QualityTerm = {
  /** False for a diagnostic, which alone never makes a record assessed. */
  assessed: boolean;
  defect: boolean;
  /** True when an open gap on this assessed check halves the record's score. */
  essential?: boolean;
  state: "not_applicable" | "satisfied" | "gap" | "excepted";
};

/**
 * The one status rule; `statusFromStates` in the web repo's `data-quality/sql.ts`
 * spells it in SQL. A defect outranks a gap. With nothing unresolved, a record
 * with no assessed check applying is not assessed, which is not complete.
 */
export const qualityStatusOf = (
  terms: readonly QualityTerm[],
): DataQualityStatus => {
  const applicable = terms.filter((term) => term.state !== "not_applicable");
  const gaps = applicable.filter((term) => term.state === "gap");
  if (gaps.some((term) => term.defect)) return "defect";
  if (gaps.length > 0) return "needs_data";
  if (!applicable.some((term) => term.assessed)) return "not_assessed";
  return applicable.some((term) => term.state === "excepted")
    ? "complete_with_exceptions"
    : "complete";
};

/** Count each applicable assessment once. Diagnostics still determine status. */
export function qualityCompleteness(terms: readonly QualityTerm[]) {
  let passed = 0;
  let missing = 0;
  let exempt = 0;
  let essentialGap = false;
  for (const term of terms) {
    if (!term.assessed) continue;
    if (term.state === "satisfied") passed++;
    if (term.state === "gap") {
      missing++;
      if (term.essential) essentialGap = true;
    }
    if (term.state === "excepted") exempt++;
  }
  return {
    passed,
    missing,
    exempt,
    score: completenessScore(passed, missing, essentialGap),
  };
}

export function completenessScore(
  passed: number,
  missing: number,
  essentialGap = false,
): number | null {
  const counted = passed + missing;
  if (counted === 0) return null;
  if (missing === 0) return 100;
  const scale = essentialGap ? 50 : 100;
  return Math.min(99, Math.round((scale * passed) / counted));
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
