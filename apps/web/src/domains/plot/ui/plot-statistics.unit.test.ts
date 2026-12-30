import type { PlotBucket } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import {
  analyzeRelationship,
  computeMidranks,
  computeOrdinaryLeastSquares,
  computePearsonR,
  computeSeriesChanges,
  computeSpearmanRho,
  describeRelationshipLag,
} from "./plot-statistics";

function makeBuckets(count: number, partialLast = false): PlotBucket[] {
  return Array.from({ length: count }, (_, i) => {
    const day = String(i + 1).padStart(2, "0");
    return {
      key: `2030-01-${day}`,
      label: `Jan ${i + 1}`,
      start: `2030-01-${day}`,
      end: `2030-01-${day}`,
      isPartial: partialLast && i === count - 1,
    };
  });
}

describe("plot-statistics", () => {
  it("computes exact midranks for tied values and Spearman rho with ties", () => {
    expect(computeMidranks([10, 20, 20, 30])).toEqual([1, 2.5, 2.5, 4]);
    expect(computeMidranks([5, 5, 5])).toEqual([2, 2, 2]);

    const xs = [1, 2, 2, 4, 5];
    const ys = [10, 20, 20, 40, 50];
    expect(computeSpearmanRho(xs, ys)).toBeCloseTo(1, 6);

    const rev = [50, 40, 20, 20, 10];
    expect(computeSpearmanRho([1, 2, 3, 3, 5], rev)).toBeCloseTo(-1, 6);
  });

  it("computes OLS slope, intercept, and R² bounded by observed X", () => {
    const ols = computeOrdinaryLeastSquares([1, 2, 3, 4], [3, 5, 7, 9]);
    expect(ols).not.toBeNull();
    expect(ols?.slope).toBeCloseTo(2, 6);
    expect(ols?.intercept).toBeCloseTo(1, 6);
    expect(ols?.rSquared).toBeCloseTo(1, 6);
    expect(ols?.xMin).toBe(1);
    expect(ols?.xMax).toBe(4);
    expect(ols?.predict(2.5)).toBeCloseTo(6, 6);
  });

  it("suppresses fits and correlations for constant inputs or fewer than 3 pairs", () => {
    expect(computePearsonR([1, 2], [3, 4])).toBeNull();
    expect(computeOrdinaryLeastSquares([1, 2], [3, 4])).toBeNull();

    const buckets = makeBuckets(5);
    const analysis = analyzeRelationship({
      buckets,
      granularity: "day",
      xSeries: { label: "Constant X", values: [7, 7, 7, 7, 7] },
      ySeries: { label: "Y", values: [1, 2, 3, 4, 5] },
    });
    expect(analysis.pearsonR).toBeNull();
    expect(analysis.spearmanRho).toBeNull();
    expect(analysis.ols).toBeNull();
    expect(analysis.cautions.map((c) => c.code)).toContain("constant_input");
  });

  it("tracks joint exclusions for missing X, missing Y, missing both, partial buckets, and lag edges", () => {
    const buckets = makeBuckets(8, true);
    const analysis = analyzeRelationship({
      buckets,
      granularity: "day",
      xSeries: {
        label: "Sleep",
        values: [7, null, 8, null, 6.5, 7.5, 8.2, 7.0],
      },
      ySeries: {
        label: "Weight",
        values: [160, 159, null, null, 158.5, 158, 157.8, 157.5],
      },
      lag: 0,
      excludePartial: true,
    });

    expect(analysis.exclusions).toEqual({
      totalAlignedCandidates: 8,
      includedPairs: 4, // indices 0, 4, 5, 6
      missingX: 1, // index 1
      missingY: 1, // index 2
      missingBoth: 1, // index 3
      excludedPartial: 1, // index 7
      excludedOutOfRangeLag: 0,
      coverageRatio: 0.5,
    });
    expect(analysis.pairs.map((p) => p.xBucketIndex)).toEqual([0, 4, 5, 6]);
    expect(analysis.cautions.map((c) => c.code)).toContain("tiny_sample");
    expect(analysis.cautions.map((c) => c.code)).toContain("low_coverage");
  });

  it("applies positive and negative lag alignment accurately with plain-language descriptions", () => {
    const buckets = makeBuckets(6);
    // y[t + 1] = 2 * x[t]
    const analysis = analyzeRelationship({
      buckets,
      granularity: "day",
      xSeries: { label: "Sleep", values: [6, 7, 8, 9, 10, 11] },
      ySeries: { label: "Energy", values: [100, 12, 14, 16, 18, 20] },
      lag: 1,
    });
    expect(analysis.exclusions.excludedOutOfRangeLag).toBe(1);
    expect(analysis.pairs).toHaveLength(5);
    expect(analysis.pairs[0]?.xBucketIndex).toBe(0);
    expect(analysis.pairs[0]?.yBucketIndex).toBe(1);
    expect(analysis.pearsonR).toBeCloseTo(1, 6);
    expect(analysis.ols?.slope).toBeCloseTo(2, 6);
    expect(analysis.lagDescription).toContain("Sleep leads Energy by 1 day");

    expect(describeRelationshipLag(-2, "week", "A", "B")).toContain(
      "B leads A by 2 weeks",
    );
    expect(describeRelationshipLag(0, "month", "A", "B")).toBe(
      "Same month (no lag)",
    );
  });

  it("computes change-versus-change pairs and flags outliers and time dependence", () => {
    expect(computeSeriesChanges([10, 12, null, 15, 18])).toEqual([
      null,
      2,
      null,
      null,
      3,
    ]);

    const buckets = makeBuckets(12);
    const drifting = analyzeRelationship({
      buckets,
      granularity: "day",
      xSeries: {
        label: "X",
        values: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      },
      ySeries: {
        label: "Y",
        values: [10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 100],
      },
      transform: "levels",
    });
    expect(drifting.cautions.map((c) => c.code)).toContain("time_dependence");
    expect(drifting.cautions.map((c) => c.code)).toContain("outliers");
    expect(drifting.pairs.some((p) => p.isOutlier)).toBe(true);

    // In change mode, first bucket has no prior so 11 pairs
    const changes = analyzeRelationship({
      buckets,
      granularity: "day",
      xSeries: {
        label: "X",
        values: [1, 3, 4, 7, 8, 12, 13, 18, 19, 25, 26, 33],
      },
      ySeries: {
        label: "Y",
        values: [10, 14, 16, 22, 24, 32, 34, 44, 46, 58, 60, 74],
      },
      transform: "change",
    });
    expect(changes.pairs).toHaveLength(11);
    expect(changes.pearsonR).toBeCloseTo(1, 6);
    expect(changes.ols?.slope).toBeCloseTo(2, 6);
  });

  it("excludes historical partial boundary buckets and series-specific partial quality", () => {
    // Weekly buckets spanning a mid-week start (2030-01-03) and mid-week end (2030-01-25)
    // where none have `isPartial: true` because they are historical.
    const weeklyBuckets: PlotBucket[] = [
      {
        key: "2029-12-31",
        label: "Dec 31",
        start: "2029-12-31",
        end: "2030-01-06",
        isPartial: false,
      },
      {
        key: "2030-01-07",
        label: "Jan 7",
        start: "2030-01-07",
        end: "2030-01-13",
        isPartial: false,
      },
      {
        key: "2030-01-14",
        label: "Jan 14",
        start: "2030-01-14",
        end: "2030-01-20",
        isPartial: false,
      },
      {
        key: "2030-01-21",
        label: "Jan 21",
        start: "2030-01-21",
        end: "2030-01-27",
        isPartial: false,
      },
    ];

    const analysis = analyzeRelationship({
      buckets: weeklyBuckets,
      granularity: "week",
      dateFrom: "2030-01-03",
      dateTo: "2030-01-25",
      xSeries: {
        label: "Sleep",
        values: [6.0, 7.0, 7.5, 8.0],
        meta: { quality: ["observed", "partial", "observed", "observed"] },
      },
      ySeries: {
        label: "Weight",
        values: [170, 169, 168, 167],
        meta: { quality: ["observed", "observed", "observed", "observed"] },
      },
      excludePartial: true,
    });

    // Bucket 0 clipped by dateFrom, bucket 1 has xSeries quality "partial",
    // bucket 3 clipped by dateTo -> only bucket 2 survives.
    expect(analysis.exclusions.excludedPartial).toBe(3);
    expect(analysis.pairs.map((p) => p.xBucketIndex)).toEqual([2]);

    // When excludePartial is false, all 4 buckets are included.
    const included = analyzeRelationship({
      buckets: weeklyBuckets,
      granularity: "week",
      dateFrom: "2030-01-03",
      dateTo: "2030-01-25",
      xSeries: {
        label: "Sleep",
        values: [6.0, 7.0, 7.5, 8.0],
        meta: { quality: ["observed", "partial", "observed", "observed"] },
      },
      ySeries: {
        label: "Weight",
        values: [170, 169, 168, 167],
      },
      excludePartial: false,
    });
    expect(included.exclusions.excludedPartial).toBe(0);
    expect(included.pairs).toHaveLength(4);
  });

  it("does not treat observations separated by empty buckets as adjacent", () => {
    const values = [1, null, 2, null, 3, null, 4, null, 5, null, 6, null, 7];
    const result = analyzeRelationship({
      buckets: makeBuckets(values.length),
      granularity: "day",
      xSeries: { label: "X", values },
      ySeries: { label: "Y", values },
      transform: "levels",
    });
    expect(result.pairs).toHaveLength(7);
    expect(result.cautions.map((caution) => caution.code)).not.toContain(
      "time_dependence",
    );
  });

  it("refuses to pair observations across mismatched or unverified member scopes", () => {
    const buckets = makeBuckets(5);
    const mismatched = analyzeRelationship({
      buckets,
      granularity: "day",
      xSeries: { label: "Sleep", values: [7, 7.5, 8, 6.5, 7.2] },
      ySeries: { label: "Weight", values: [170, 169.5, 169, 170.2, 169.8] },
      xMember: "LPY-2222",
      yMember: "LPY-3333",
    });
    expect(mismatched.pairs).toHaveLength(0);
    expect(mismatched.pearsonR).toBeNull();
    expect(mismatched.spearmanRho).toBeNull();
    expect(mismatched.ols).toBeNull();
    expect(mismatched.cautions.map((c) => c.code)).toContain("member_mismatch");

    // Explicit member vs unspecified default member also fails closed.
    const unverified = analyzeRelationship({
      buckets,
      granularity: "day",
      xSeries: { label: "Sleep", values: [7, 7.5, 8, 6.5, 7.2] },
      ySeries: { label: "Weight", values: [170, 169.5, 169, 170.2, 169.8] },
      xMember: "LPY-2222",
      yMember: null,
    });
    expect(unverified.pairs).toHaveLength(0);
    expect(unverified.cautions.map((c) => c.code)).toContain("member_mismatch");

    // Matching members succeed normally.
    const matched = analyzeRelationship({
      buckets,
      granularity: "day",
      xSeries: { label: "Sleep", values: [7, 7.5, 8, 6.5, 7.2] },
      ySeries: { label: "Weight", values: [170, 169.5, 169, 170.2, 169.8] },
      xMember: "LPY-2222",
      yMember: "LPY-2222",
    });
    expect(matched.pairs).toHaveLength(5);
    expect(matched.cautions.map((c) => c.code)).not.toContain(
      "member_mismatch",
    );
  });
});
