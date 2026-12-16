import { describe, expect, it } from "vite-plus/test";

import {
  buildTrendlineSeries,
  computeLinearTrend,
  computeRollingAverage,
  rollingWindowForGranularity,
} from "./plot-trendline";

describe("plot-trendline", () => {
  it("computes gap-aware trailing rolling average without fabricating flat lines across outages", () => {
    const values = [2000, 2200, 6000, null, null, null, null, 1800, 2000];
    const rolled = computeRollingAverage(values, 3, 2);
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
    const line = computeLinearTrend(values);
    expect(line[0]).toBeNull();
    expect(line[7]).toBeNull();
    expect(line[1]).toBe(10);
    expect(line[3]).toBe(20);
    expect(line[4]).toBe(25);
    expect(line[6]).toBe(35);
  });

  it("returns null linear trend when fewer than 3 finite points exist", () => {
    expect(computeLinearTrend([100, null, 200])).toEqual([null, null, null]);
    expect(buildTrendlineSeries([100, null, 200], "linear", "day")).toBeNull();
  });

  it("selects appropriate rolling windows by granularity", () => {
    expect(rollingWindowForGranularity("day", 900).label).toBe("30d avg");
    expect(rollingWindowForGranularity("day", 365).label).toBe("14d avg");
    expect(rollingWindowForGranularity("day", 14).label).toBe("7d avg");
    expect(rollingWindowForGranularity("week", 26).label).toBe("4w avg");
    expect(rollingWindowForGranularity("month", 12).label).toBe("3m avg");
  });
});
