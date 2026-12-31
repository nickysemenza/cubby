import vectors from "@cubby/schemas/golden-vectors/nutrition-progress.json";
import type { MeasureEstimate } from "@cubby/schemas/nutrition";
import { expect, it } from "vite-plus/test";

import { intakeSupportsGoals } from "../intake-evidence";
import { nutritionProgress } from "./nutrition-progress";

it.each(vectors.cases)(
  "$label",
  ({ certain, possible, target, budget, solid, faded, over }) => {
    expect(nutritionProgress(certain, possible, target, budget)).toEqual({
      solid,
      faded,
      over,
    });
  },
);

it.each(vectors.evidenceCases)("$label", ({ entries, certain }) => {
  const supported = entries.reduce((sum, entry) => {
    const estimate: MeasureEstimate = {
      status: "complete",
      lower: entry.lower,
      upper: entry.upper ?? null,
      coverage: {
        covered: 1,
        total: 1,
        alternativesCovered: entry.alternativesCovered,
        alternativesTotal: entry.alternativesTotal,
        supplementFdcIds: entry.supplemented ? [1] : undefined,
      },
    };
    return (
      sum +
      (intakeSupportsGoals(estimate, entry.rough ?? false, entry.stale)
        ? entry.lower
        : 0)
    );
  }, 0);
  expect(supported).toBe(certain);
});
