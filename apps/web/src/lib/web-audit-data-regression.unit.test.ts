import { describe, expect, it } from "vite-plus/test";

import {
  buildCheckInProposal,
  buildWeeklyMacroTargets,
  DEFAULT_SOURCE_PRECEDENCE,
  type CoachingProgramConfig,
} from "./coaching-algorithm";
import { isAbortError, isUncertainOperationError } from "./error-utils";
import { generateLabelCsv } from "./label-generator";
import { computeDualCost } from "./quantity-presentation-core";

describe("serialized operation cancellations", () => {
  const transportError = (name: string) => ({
    message: "Transport failed",
    data: {
      code: "NETWORK_ERROR",
      diagnostics: {
        origin: "server",
        operation: "entity.mutate",
        stage: "http",
        causes: [{ name, message: "Request interrupted" }],
      },
    },
  });

  it("classifies a validated abort as a cancellation", () => {
    const error = transportError("AbortError");
    expect(isAbortError(error)).toBe(true);
    expect(isUncertainOperationError(error)).toBe(false);
  });

  it("keeps a network failure without an abort cause uncertain", () => {
    expect(isUncertainOperationError(transportError("Error"))).toBe(true);
  });
});

it("quotes comma, newline, carriage return, and quote-only label names", () => {
  const csv = generateLabelCsv([
    { shortcode: "p-123", name: '12" tray' },
    { shortcode: "p-456", name: "Line one\nLine two" },
    { shortcode: "p-789", name: "A\rB" },
    { shortcode: "p-321", name: "A, B" },
  ]);
  expect(csv).toMatch(
    /p-123,"12"" tray",[^\n]+\np-456,"Line one\nLine two",[^\n]+\np-789,"A\rB",[^\n]+\np-321,"A, B",[^\n]+$/,
  );
});

it.each([
  [1.1, 1.15, true],
  [1.15, 1.1, true],
  [1.1, 1.14999, false],
  [1000.1, 1000.15, true],
])(
  "tests the five-cent cost threshold for used=%s and checkout=%s",
  (estimatedCost, checkoutCost, hasOverages) => {
    expect(computeDualCost([{ estimatedCost, checkoutCost }]).hasOverages).toBe(
      hasOverages,
    );
  },
);

it.each(["manual", "adaptive"] as const)(
  "reports the published calorie change when a %s proposal normalizes an edited target",
  (coachingMode) => {
    const program = {
      effectiveFrom: "2026-01-01",
      effectiveTo: null,
      goalKind: "lose",
      targetWeightKg: 75,
      weeklyRatePct: 0.5,
      initialExpenditureKcal: 2400,
      calorieFloorKcal: 1400,
      proteinTargetMode: "g_per_kg",
      proteinTargetValue: 1.8,
      fatSharePct: 28,
      dayDistribution: { mode: "even" },
      checkInWeekday: 1,
      coachingMode,
      cutoverDate: null,
      sourcePrecedence: DEFAULT_SOURCE_PRECEDENCE,
      activeTargetKcal: 2000,
    } satisfies CoachingProgramConfig;
    const edited = buildWeeklyMacroTargets({
      averageKcal: 2000,
      referenceWeightKg: 75,
      calorieFloorKcal: program.calorieFloorKcal,
      proteinTargetMode: program.proteinTargetMode,
      proteinTargetValue: program.proteinTargetValue,
      fatSharePct: program.fatSharePct,
      dayDistribution: {
        mode: "weekday_weekend",
        weekendShiftPct: 0.6,
        weekendDays: ["sat", "sun"],
      },
    });
    expect(edited.targets.average.kcal).toBe(1999);
    const proposal = buildCheckInProposal({
      checkInDate: "2026-01-12",
      program,
      seriesUpToCheckIn: [],
      previousTargetKcal: edited.targets.average.kcal,
    });
    expect(proposal).toMatchObject({ proposedTargetKcal: 2000, deltaKcal: 1 });
  },
);
