import { describe, expect, it } from "vite-plus/test";

import {
  buildTrendlineSeries,
  computeLinearTrendDetailed,
  computeRollingAverageDetailed,
  rollingWindowForGranularity,
} from "./plot-trendline";

describe("plot-trendline", () => {
  it("computes gap-aware trailing rolling average without fabricating flat lines across outages", () => {
    const values = [2000, 2200, 6000, null, null, null, null, 1800, 2000];
    const rolled = computeRollingAverageDetailed(values, 3, 2, {
      requireCurrent: false,
    }).values;
    expect(rolled[0]).toBeNull(); // only 1 sample so far
    expect(rolled[1]).toBe(2100);
    expect(rolled[2]).toBe(3400);
    expect(rolled[3]).toBe(4100); // [2200, 6000, null]
    expect(rolled[4]).toBeNull(); // only [6000] in last 3
    expect(rolled[5]).toBeNull(); // outage
    expect(rolled[6]).toBeNull(); // outage
    expect(rolled[7]).toBeNull(); // only [1800] so far after gap
    expect(rolled[8]).toBe(1900); // [1800, 2000]
  });

  it("fits OLS linear trend only between first and last observed buckets", () => {
    const values = [null, 10, null, 20, 25, null, 35, null];
    const detail = computeLinearTrendDetailed(values);
    expect(detail).not.toBeNull();
    const line = detail!.values;
    expect(line[0]).toBeNull();
    expect(line[7]).toBeNull();
    expect(line[1]).toBe(10);
    expect(line[3]).toBe(20);
    expect(line[4]).toBe(25);
    expect(line[6]).toBe(35);
  });

  it("returns null linear trend when fewer than 3 finite points exist", () => {
    expect(computeLinearTrendDetailed([100, null, 200])).toBeNull();
    expect(buildTrendlineSeries([100, null, 200], "linear", "day")).toBeNull();
  });

  it("selects appropriate rolling windows by granularity", () => {
    expect(rollingWindowForGranularity("day", 900).label).toBe("30d avg");
    expect(rollingWindowForGranularity("day", 365).label).toBe("14d avg");
    expect(rollingWindowForGranularity("day", 14).label).toBe("7d avg");
    expect(rollingWindowForGranularity("week", 26).label).toBe("4w avg");
    expect(rollingWindowForGranularity("month", 12).label).toBe("3m avg");
  });

  it("requires a current observation, discloses window coverage, and splits at long gaps", () => {
    const values = [10, 20, null, null, null, 40, 50];
    const detailed = computeRollingAverageDetailed(values, 5, 2, {
      requireCurrent: true,
      maxGapRun: 2,
    });
    expect(detailed.values[0]).toBeNull();
    expect(detailed.values[1]).toBe(15);
    expect(detailed.sampleCounts[1]).toBe(2);
    // Missing current observations emit null instead of trailing phantom values.
    expect(detailed.values[2]).toBeNull();
    expect(detailed.values[3]).toBeNull();
    expect(detailed.values[4]).toBeNull();
    // After a 3-bucket gap, index 5 only sees [40] (split at gap), so null until index 6.
    expect(detailed.values[5]).toBeNull();
    expect(detailed.sampleCounts[5]).toBe(1);
    expect(detailed.values[6]).toBe(45);
    expect(detailed.sampleCounts[6]).toBe(2);
  });

  it("computes time-trend slope and R² and suppresses constant inputs", () => {
    const linear = computeLinearTrendDetailed([10, 12, 14, 16]);
    expect(linear).not.toBeNull();
    expect(linear?.slopePerBucket).toBeCloseTo(2, 6);
    expect(linear?.rSquared).toBeCloseTo(1, 6);
    expect(linear?.sampleCount).toBe(4);

    expect(computeLinearTrendDetailed([5, 5, 5, 5])).toBeNull();
  });

  it("breaks coarse monthly rolling averages at single-month gaps while keeping daily skips bridged", () => {
    const monthly = buildTrendlineSeries(
      [174.3, null, 186, 184],
      "rolling",
      "month",
    );
    expect(monthly?.values).toEqual([null, null, null, 185]);

    const daily = buildTrendlineSeries([174, null, 176, 178], "rolling", "day");
    expect(daily?.values).toEqual([null, null, 175, 176]);
  });
});
