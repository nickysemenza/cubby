import { describe, expect, it } from "vite-plus/test";

import {
  findSingleInternalGaps,
  isGapBridgeEligible,
  isLonePoint,
  isModeledTrendMetric,
  resolveFocusBounds,
  resolveLogScaleEligibility,
  resolveYAxisScale,
} from "./plot-scale";

describe("plot-scale", () => {
  it("finds only single-bucket internal gaps and leaves multi-bucket or edge gaps open", () => {
    const values = [null, 10, null, 20, null, null, 30, null];
    expect(findSingleInternalGaps(values)).toEqual([
      {
        gapIndex: 2,
        prevIndex: 1,
        prevValue: 10,
        nextIndex: 3,
        nextValue: 20,
      },
    ]);
  });

  it("identifies lone points that have no adjacent finite neighbors", () => {
    const values = [null, 12, null, 14, 15, null, 20];
    expect(isLonePoint(values, 0)).toBe(false);
    expect(isLonePoint(values, 1)).toBe(true);
    expect(isLonePoint(values, 3)).toBe(false);
    expect(isLonePoint(values, 4)).toBe(false);
    expect(isLonePoint(values, 6)).toBe(true);
  });

  it("permits gap bridging only on explicitly continuous non-bar gap series", () => {
    expect(
      isGapBridgeEligible(
        {
          metric: "coaching.scale_weight",
          missingPolicy: "gap",
          additive: false,
          aggregation: "avg",
        },
        false,
      ),
    ).toBe(true);
    expect(
      isGapBridgeEligible(
        {
          metric: "health.resting_hr",
          missingPolicy: "gap",
          additive: false,
          aggregation: "avg",
        },
        false,
      ),
    ).toBe(true);
    // Shipment percentiles have missingPolicy: "gap" and defaultChart: "line",
    // but are discrete delivery-cohort percentiles — never eligible to bridge.
    expect(
      isGapBridgeEligible(
        {
          metric: "shipment.order_to_delivery_p50_days",
          missingPolicy: "gap",
          additive: false,
          aggregation: "p50",
        },
        false,
      ),
    ).toBe(false);
    expect(
      isGapBridgeEligible(
        {
          metric: "shipment.notice_to_delivery_p90_days",
          missingPolicy: "gap",
          additive: false,
          aggregation: "p90",
        },
        false,
      ),
    ).toBe(false);
    // Discrete nightly/daily gap series are not continuous state series.
    expect(
      isGapBridgeEligible(
        {
          metric: "health.sleep_duration",
          missingPolicy: "gap",
          additive: false,
          aggregation: "avg",
        },
        false,
      ),
    ).toBe(false);
    expect(
      isGapBridgeEligible(
        {
          metric: "expense.spending_net",
          missingPolicy: "zero",
          additive: true,
          aggregation: "sum",
        },
        false,
      ),
    ).toBe(false);
    expect(
      isGapBridgeEligible(
        {
          metric: "coaching.scale_weight",
          missingPolicy: "gap",
          additive: false,
          aggregation: "avg",
        },
        true,
      ),
    ).toBe(false);
  });

  it("flags modeled trend metrics to avoid double smoothing", () => {
    expect(isModeledTrendMetric("coaching.trend_weight")).toBe(true);
    expect(isModeledTrendMetric("coaching.scale_weight")).toBe(false);
  });

  it("enforces positive-only log scale without forcing logs on zero or negative values", () => {
    expect(resolveLogScaleEligibility([1, 2, 10]).eligible).toBe(true);
    expect(resolveLogScaleEligibility([0, 2, 10]).eligible).toBe(false);
    expect(resolveLogScaleEligibility([-5, 2, 10]).eligible).toBe(false);
    expect(resolveLogScaleEligibility([4, 4, 4]).eligible).toBe(false);

    const fallback = resolveYAxisScale({
      mode: "log",
      unit: "currency_cents",
      seriesList: [{ id: "s", label: "Spend", values: [-100, 200, 500] }],
      barsPresent: false,
    });
    expect(fallback.effectiveMode).toBe("auto");
    expect(fallback.yAxisType).toBe("value");
    expect(fallback.fallbackReason).toContain("strictly positive");
  });

  it("computes focus bounds and out-of-bounds counts for extreme outliers, and blocks bar clipping", () => {
    const seriesList = [
      {
        id: "s",
        label: "Daily",
        values: [100, 110, 105, 115, 108, 112, 104, 118, 2500, -400],
      },
    ];
    const focus = resolveFocusBounds(seriesList, { barsPresent: false });
    expect(focus.eligible).toBe(true);
    expect(focus.bounds?.aboveCount).toBe(1);
    expect(focus.bounds?.belowCount).toBe(1);
    expect(focus.bounds?.outOfBoundsCount).toBe(2);
    expect(focus.bounds?.max).toBeLessThan(2500);
    expect(focus.bounds?.min).toBeGreaterThan(-400);

    const onBars = resolveYAxisScale({
      mode: "focus",
      unit: "currency_cents",
      seriesList,
      barsPresent: true,
    });
    expect(onBars.effectiveMode).toBe("auto");
    expect(onBars.fallbackReason).toContain("clipped bars");
  });

  it("accounts for every extreme strictly against the final focus [min, max] bounds", () => {
    const seriesList = [
      {
        id: "s",
        label: "Duration",
        values: [0.002, 0.003, 0.0025, 0.0035, 0.0028, 0.0032, 0.25],
      },
    ];
    const focus = resolveFocusBounds(seriesList, { barsPresent: false });
    expect(focus.eligible).toBe(true);
    expect(focus.bounds).not.toBeNull();
    const { min, max, outOfBoundsPoints } = focus.bounds!;
    expect(min).toBeLessThan(max);
    // Every point outside [min, max] is reported, and every reported point is outside [min, max].
    const actualOutside = seriesList[0]!.values.filter(
      (v) => v < min || v > max,
    );
    expect(outOfBoundsPoints.map((pt) => pt.value)).toEqual(actualOutside);
    expect(actualOutside).toEqual([0.25]);
  });
});
