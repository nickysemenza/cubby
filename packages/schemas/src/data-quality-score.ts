import {
  dataQualityScoreBandFloor,
  type DataQualityScoreBand,
  type DataQualityStatus,
} from "./data-quality-shape";

/** One applicable-or-not check of one record, as TS and SQL both read it. */
export type QualityTerm = {
  /** False for defects and unscored diagnostics, which never pad the denominator. */
  assessed: boolean;
  defect: boolean;
  /** Weight in the score denominator: 3 (essential), 2 (core), 1 (polish), 0 (defect/unscored). */
  weight?: number;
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

/**
 * Aggregate counts and tiered weighted score (ADR 0039). Defects carry weight 0
 * so passing defects never pad the score; waived defects still count in `exempt`
 * so any active waiver caps the score at 99.
 */
export function qualityCompleteness(terms: readonly QualityTerm[]) {
  let passed = 0;
  let missing = 0;
  let exempt = 0;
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
    if (term.state === "gap" && term.defect) {
      defectGap = true;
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
