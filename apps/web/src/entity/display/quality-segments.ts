import {
  dataCheck,
  dataCheckAssessed,
  dataCheckLabel,
  type DataQuality,
} from "@cubby/schemas/data-quality";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";

import {
  type ContributionState,
  pointsPerCheck,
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

/**
 * A record's bar from the list or detail projection alone, before any
 * explanation loads: passes as one run, then each open gap (defects
 * included, even a diagnostic one) and each accepted exception.
 */
export function segmentsFromQuality(
  quality: Pick<DataQuality, "passed" | "gaps" | "exceptions">,
): ScoreSegment[] {
  const segments: ScoreSegment[] = [];
  if (quality.passed > 0)
    segments.push({
      key: PASSED_SEGMENT,
      state: "pass",
      label: `${quality.passed} passed`,
      weight: quality.passed,
    });
  const seen = new Set<string>();
  for (const gap of quality.gaps) {
    if (seen.has(gap.check)) continue;
    if (gap.kind !== "defect" && !assessedCheck(gap.check)) continue;
    seen.add(gap.check);
    segments.push({
      key: gap.check,
      state: gap.kind === "defect" ? "defect" : "gap",
      label: labelOf(gap.check),
    });
  }
  for (const exception of quality.exceptions) {
    if (exception.state !== "active" || seen.has(exception.check)) continue;
    seen.add(exception.check);
    segments.push({
      key: exception.check,
      state: "exempt",
      label: labelOf(exception.check),
    });
  }
  return segments;
}

function contributionStateOf(check: ExplainedCheck): ContributionState {
  if (check.state === "excepted") return "exempt";
  if (check.state === "gap") return check.kind === "defect" ? "defect" : "gap";
  return check.weight > 0 ? "pass" : "diagnostic";
}

/** One check's `+pts` / `0/pts` / `exempt` against the record's denominator. */
export function contributionOf(
  check: ExplainedCheck,
  breakdown: Pick<Breakdown, "passed" | "missing">,
) {
  const state = contributionStateOf(check);
  return {
    state: check.weight > 0 || state === "exempt" ? state : "diagnostic",
    points:
      check.weight > 0
        ? pointsPerCheck(breakdown.passed + breakdown.missing)
        : 0,
  } as const;
}

/** Every check as its own segment, in the breakdown's order. */
export function segmentsFromBreakdown(
  breakdown: Pick<Breakdown, "checks">,
): ScoreSegment[] {
  return breakdown.checks.flatMap((check): ScoreSegment[] => {
    const state = contributionStateOf(check);
    if (state === "diagnostic") return [];
    // A diagnostic gap stays outside the bar unless it is a defect.
    if (check.weight === 0 && state !== "defect") return [];
    return [{ key: check.check, state, label: check.label }];
  });
}
