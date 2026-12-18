import { describe, expect, it } from "vite-plus/test";

import { activityLevels } from "./activity-levels";

describe("activityLevels", () => {
  it("ranks positive days into levels so one outlier cannot flatten the rest", () => {
    const levels = activityLevels(
      [
        { date: "2026-01-03", count: 3 },
        { date: "2026-01-01", count: 1 },
        { date: "2026-01-02", count: 2 },
        { date: "2026-01-04", count: 1000 },
        { date: "2026-01-05", count: 0 },
      ],
      { maxLevel: 4 },
    );
    expect(levels.map((day) => [day.date, day.level])).toEqual([
      ["2026-01-01", 1],
      ["2026-01-02", 2],
      ["2026-01-03", 3],
      ["2026-01-04", 4],
      ["2026-01-05", 0],
    ]);
  });

  it("sums duplicate dates, drops out-of-range days and pads both range ends", () => {
    const levels = activityLevels(
      [
        { date: "2026-02-10", count: 2 },
        { date: "2026-02-10", count: 3 },
        { date: "2026-01-01", count: 9 },
        { date: "2026-02-11", count: Number.NaN },
      ],
      { from: "2026-02-01", to: "2026-02-28" },
    );
    expect(levels).toEqual([
      { date: "2026-02-01", count: 0, level: 0 },
      { date: "2026-02-10", count: 5, level: 1 },
      { date: "2026-02-28", count: 0, level: 0 },
    ]);
  });

  it("gives equal counts one level", () => {
    const levels = activityLevels([
      { date: "2026-03-01", count: 4 },
      { date: "2026-03-02", count: 4 },
    ]);
    expect(new Set(levels.map((day) => day.level))).toEqual(new Set([1]));
  });
});
