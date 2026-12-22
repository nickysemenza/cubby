import { describe, expect, it } from "vite-plus/test";

import {
  makeCoachingDay,
  makeCoachingOverview,
} from "~/domains/coaching/coaching-overview.fixtures";
import { formatWeight } from "~/lib/coaching-format";

import {
  confidenceBadgeVariant,
  formatSignedWeightDelta,
  hasImportedHistoryContext,
} from "./coaching-model";

describe("coaching-model", () => {
  it("formats kilogram weights and signed deltas in pounds", () => {
    expect(formatWeight(75, 1)).toBe("165.3 lb");
    expect(formatWeight(null, 1)).toBe("—");
    expect(formatSignedWeightDelta(-0.5, 2)).toBe("-1.1 lb");
    expect(formatSignedWeightDelta(0.5, 2)).toBe("+1.1 lb");
    expect(formatSignedWeightDelta(0, 2)).toBe("0 lb");
  });

  it("detects imported history context cleanly so Diary-only profiles avoid migration clutter", () => {
    expect(hasImportedHistoryContext(makeCoachingOverview())).toBe(false);
    expect(
      hasImportedHistoryContext(
        makeCoachingOverview({
          historySummary: {
            hasHistoricalData: true,
            earliestDate: "2026-04-01",
            latestDate: "2026-04-14",
            dailyIntakeCount: 5,
            foodEntryCount: 0,
            bodyMeasurementCount: 0,
            targetSnapshotCount: 0,
            trendBenchmarkCount: 0,
            expenditureBenchmarkCount: 0,
          },
        }),
      ),
    ).toBe(true);
    expect(
      hasImportedHistoryContext(
        makeCoachingOverview({
          program: {
            ...makeCoachingOverview().program!,
            cutoverDate: "2026-04-10",
          },
        }),
      ),
    ).toBe(true);
    expect(
      hasImportedHistoryContext(
        makeCoachingOverview({
          series: [
            makeCoachingDay("2026-04-14", {
              benchmarks: {
                trendWeightKg: 75.0,
                trendSource: "synthetic_ref",
                expenditureKcal: null,
                expenditureSource: null,
                historicalTargetKcal: null,
                historicalTargetSource: null,
              },
            }),
          ],
        }),
      ),
    ).toBe(true);

    expect(confidenceBadgeVariant("high")).toBe("positive");
    expect(confidenceBadgeVariant("medium")).toBe("secondary");
    expect(confidenceBadgeVariant("low")).toBe("warning");
    expect(confidenceBadgeVariant("none")).toBe("outline");
  });
});
