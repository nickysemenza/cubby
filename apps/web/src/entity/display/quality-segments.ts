import {
  dataCheck,
  dataCheckAssessed,
  dataCheckEssential,
  dataCheckLabel,
  dataCheckWeight,
  type DataQuality,
} from "@cubby/schemas/data-quality";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";

import {
  type ContributionState,
  pointsForWeight,
  type ScoreSegment,
} from "~/ui/machinery/score-contribution";

export type ExplainedCheck = NonNullable<
  FieldExplanationOutput["qualityBreakdown"]
>["checks"][number];
type Breakdown = NonNullable<FieldExplanationOutput["qualityBreakdown"]>;

/** The key of the grouped passing segment a record-level bar draws. */
export const PASSED_SEGMENT = "passed";

const labelOf = (check: string) => {
  const parsed = dataCheck.safeParse(check);
  return parsed.success ? dataCheckLabel[parsed.data] : check;
};
const assessedCheck = (check: string) => {
  const parsed = dataCheck.safeParse(check);
  return parsed.success ? dataCheckAssessed[parsed.data] : true;
};
const weightOf = (check: string) => {
  const parsed = dataCheck.safeParse(check);
  return parsed.success ? dataCheckWeight[parsed.data] : 1;
};
const essentialCheck = (check: string) => {
  const parsed = dataCheck.safeParse(check);
  return parsed.success ? dataCheckEssential[parsed.data] : false;
};

/**
 * A record's proportional 3:2:1 bar from the list or detail projection alone:
 * open defects and essential gaps lead, then core/polish gaps, passing weight,
 * and accepted exceptions.
 */
export function segmentsFromQuality(
  quality: Pick<DataQuality, "passed" | "gaps" | "exceptions" | "earnedWeight">,
): ScoreSegment[] {
  const segments: ScoreSegment[] = [];
  const seen = new Set<string>();
  const defectSegs: ScoreSegment[] = [];
  const essentialSegs: ScoreSegment[] = [];
  const otherGapSegs: ScoreSegment[] = [];
  for (const gap of quality.gaps) {
    if (seen.has(gap.check)) continue;
    if (gap.kind !== "defect" && !assessedCheck(gap.check)) continue;
    seen.add(gap.check);
    if (gap.kind === "defect") {
      defectSegs.push({
        key: gap.check,
        state: "defect",
        label: labelOf(gap.check),
        weight: 2,
      });
    } else if (essentialCheck(gap.check)) {
      essentialSegs.push({
        key: gap.check,
        state: "essential_gap",
        label: labelOf(gap.check),
        weight: weightOf(gap.check) || 3,
      });
    } else {
      otherGapSegs.push({
        key: gap.check,
        state: "gap",
        label: labelOf(gap.check),
        weight: weightOf(gap.check) || 1,
      });
    }
  }
  segments.push(...defectSegs, ...essentialSegs, ...otherGapSegs);
  const passWeight = quality.earnedWeight ?? quality.passed;
  if (passWeight > 0)
    segments.push({
      key: PASSED_SEGMENT,
      state: "pass",
      label: `${quality.passed} passed`,
      weight: passWeight,
    });
  for (const exception of quality.exceptions) {
    if (exception.state !== "active" || seen.has(exception.check)) continue;
    seen.add(exception.check);
    segments.push({
      key: exception.check,
      state: "exempt",
      label: labelOf(exception.check),
      weight: weightOf(exception.check) || 1,
    });
  }
  return segments;
}

function contributionStateOf(check: ExplainedCheck): ContributionState {
  if (check.state === "excepted") return "exempt";
  if (check.state === "gap") {
    if (check.kind === "defect") return "defect";
    return check.tier === "essential" || check.weight === 3
      ? "essential_gap"
      : "gap";
  }
  return check.weight > 0 ? "pass" : "diagnostic";
}

/** One check's `+pts` / `0/pts` / `exempt` / `defect` / `clean` against total weight. */
export function contributionOf(
  check: ExplainedCheck,
  breakdown: Pick<Breakdown, "passed" | "missing"> &
    Partial<Pick<Breakdown, "expectedWeight">>,
) {
  const state = contributionStateOf(check);
  const totalWeight =
    breakdown.expectedWeight && breakdown.expectedWeight > 0
      ? breakdown.expectedWeight
      : breakdown.passed + breakdown.missing;
  return {
    state:
      check.weight > 0 || state === "exempt" || state === "defect"
        ? state
        : "diagnostic",
    points: check.weight > 0 ? pointsForWeight(check.weight, totalWeight) : 0,
  } as const;
}

/** Every check as its own proportionally weighted segment, gaps first by severity. */
export function segmentsFromBreakdown(
  breakdown: Pick<Breakdown, "checks">,
): ScoreSegment[] {
  return breakdown.checks.flatMap((check): ScoreSegment[] => {
    const state = contributionStateOf(check);
    if (state === "diagnostic") return [];
    if (check.weight === 0 && state !== "defect" && state !== "exempt")
      return [];
    return [
      {
        key: check.check,
        state,
        label: check.label,
        weight: check.weight > 0 ? check.weight : 2,
      },
    ];
  });
}
