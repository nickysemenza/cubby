import {
  estimateCoverage,
  hasKnownEstimate,
  type MeasureEstimate,
} from "@cubby/schemas/nutrition";

export function hasMissingAlternatives(estimate: MeasureEstimate): boolean {
  const coverage = estimateCoverage(estimate);
  return (
    coverage?.alternativesCovered != null &&
    coverage.alternativesTotal != null &&
    coverage.alternativesCovered < coverage.alternativesTotal
  );
}

/** Evidence that can contribute to the confirmed lower bound of an intake. */
export function intakeSupportsGoals(
  estimate: MeasureEstimate,
  rough: boolean,
  stale?: boolean,
): boolean {
  return (
    !rough &&
    !stale &&
    !hasMissingAlternatives(estimate) &&
    !(hasKnownEstimate(estimate) && estimate.coverage.supplementFdcIds?.length)
  );
}
