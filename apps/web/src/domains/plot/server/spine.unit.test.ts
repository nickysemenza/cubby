import { describe, expect, it } from "vite-plus/test";

import {
  bucketDaily,
  bucketKeyForDate,
  buildTimeSpine,
  computeCompareRange,
  pairCompareValues,
  weekStartPlainDate,
} from "./spine";

describe("plot time spine", () => {
  it("aligns ISO Monday week starts across year boundaries", () => {
    // 2026-01-01 is a Thursday -> Monday is 2025-12-29
    expect(weekStartPlainDate("2026-01-01")).toBe("2025-12-29");
    expect(weekStartPlainDate("2026-01-04")).toBe("2025-12-29");
    expect(weekStartPlainDate("2026-01-05")).toBe("2026-01-05");
  });

  it("builds monthly buckets with exact start/end bounds and partial flag", () => {
    const spine = buildTimeSpine(
      "2026-01-15",
      "2026-03-10",
      "month",
      "2026-03-10",
    );
    expect(spine.truncated).toBe(false);
    expect(spine.buckets.map((b) => b.key)).toEqual([
      "2026-01",
      "2026-02",
      "2026-03",
    ]);
    expect(spine.buckets[1]).toMatchObject({
      start: "2026-02-01",
      end: "2026-02-28",
      isPartial: false,
    });
    expect(spine.buckets[2]?.isPartial).toBe(true);
    expect(bucketKeyForDate("2026-02-14", "month")).toBe("2026-02");
  });

  it("computes granularity-aligned previous_period and leap-safe prior_year windows", () => {
    // Monthly previous_period shifts by whole calendar months so buckets align 1:1
    expect(
      computeCompareRange(
        "2026-03-01",
        "2026-03-31",
        "previous_period",
        "month",
      ),
    ).toEqual({
      dateFrom: "2026-02-01",
      dateTo: "2026-02-28",
    });
    // Daily previous_period shifts by exact day span
    expect(
      computeCompareRange("2026-03-01", "2026-03-31", "previous_period", "day"),
    ).toEqual({
      dateFrom: "2026-01-29",
      dateTo: "2026-02-28",
    });
    // Weekly previous_period shifts by whole ISO weeks
    expect(
      computeCompareRange(
        "2026-03-02",
        "2026-03-15",
        "previous_period",
        "week",
      ),
    ).toEqual({
      dateFrom: "2026-02-16",
      dateTo: "2026-03-01",
    });
    // Leap day clamps cleanly to Feb 28 in non-leap prior year
    expect(
      computeCompareRange("2024-02-01", "2024-02-29", "prior_year", "month"),
    ).toEqual({
      dateFrom: "2023-02-01",
      dateTo: "2023-02-28",
    });
    expect(
      computeCompareRange("2026-01-01", "2026-01-31", "none", "month"),
    ).toBeNull();
  });

  it("aligns rolling windows to disjoint matching calendar buckets", () => {
    // 1Y rolling window (Dec 17, 2025 -> Dec 16, 2026, 365 days) under month granularity
    expect(
      computeCompareRange(
        "2025-12-17",
        "2026-12-16",
        "previous_period",
        "month",
      ),
    ).toEqual({
      dateFrom: "2024-12-17",
      dateTo: "2025-12-16",
    });
    // Keep the same elapsed days in the first and last partial months.
    expect(
      computeCompareRange(
        "2026-09-18",
        "2026-12-16",
        "previous_period",
        "month",
      ),
    ).toEqual({
      dateFrom: "2026-06-18",
      dateTo: "2026-09-16",
    });
    // Non-aligned weekly window shifts by exact inclusive days
    expect(
      computeCompareRange(
        "2026-03-04",
        "2026-03-17",
        "previous_period",
        "week",
      ),
    ).toEqual({
      dateFrom: "2026-02-18",
      dateTo: "2026-03-03",
    });
    expect(
      computeCompareRange(
        "2026-03-04",
        "2026-03-13",
        "previous_period",
        "week",
      ),
    ).toEqual({
      dateFrom: "2026-02-18",
      dateTo: "2026-02-27",
    });
    expect(
      computeCompareRange(
        "2026-03-01",
        "2026-03-14",
        "previous_period",
        "month",
      ),
    ).toEqual({
      dateFrom: "2026-02-01",
      dateTo: "2026-02-14",
    });
    // Unequal bucket counts refuse index-padded overlays
    expect(pairCompareValues([10, 20, 30], 4)).toBeNull();
    expect(pairCompareValues([10, 20, 30, 40], 4)).toEqual([10, 20, 30, 40]);
  });

  it("keeps the latest buckets when truncated and clamps effectiveDateFrom", () => {
    const spine = buildTimeSpine(
      "2015-01-01",
      "2026-12-31",
      "day",
      "2026-12-31",
    );
    expect(spine.truncated).toBe(true);
    expect(spine.buckets.length).toBe(1826);
    expect(spine.buckets.at(-1)?.key).toBe("2026-12-31");
    expect(spine.effectiveDateFrom).toBe(spine.buckets[0]!.start);
    expect(spine.effectiveDateTo).toBe("2026-12-31");
  });
});

it("buckets only observed finite days within partial periods", () => {
  const spine = buildTimeSpine("2026-01-03", "2026-03-10", "month");
  const days = new Map([
    ["2026-01-02", 999],
    ["2026-01-03", 6],
    ["2026-01-04", 0],
    ["2026-02-01", null],
    ["2026-02-02", Infinity],
    ["2026-03-01", 9],
    ["2026-03-11", 999],
  ]);
  expect(bucketDaily(days, spine, "month", "avg")).toEqual({
    values: [3, null, 9],
    sampleCount: 3,
    sampleCounts: [2, 0, 1],
    dayMasks: [(1 << 2) | (1 << 3), 0, 1 << 0],
    total: 5,
  });
  expect(
    bucketDaily(days, spine, "month", "sum", {
      dateFrom: "2026-01-04",
      dateTo: "2026-03-10",
    }),
  ).toEqual({
    values: [0, null, 9],
    sampleCount: 2,
    sampleCounts: [1, 0, 1],
    dayMasks: [1 << 3, 0, 1 << 0],
    total: 9,
  });
});

it("emits compact 31-bit dayMasks only at week and month grains", () => {
  // Day grain omits dayMasks entirely.
  const daySpine = buildTimeSpine("2026-01-05", "2026-01-06", "day");
  const dayOut = bucketDaily(
    new Map([
      ["2026-01-05", 10],
      ["2026-01-06", 20],
    ]),
    daySpine,
    "day",
    "avg",
  );
  expect("dayMasks" in dayOut).toBe(false);

  // Week grain uses Mon=0..Sun=6 offsets.
  // 2026-01-05 is Monday (bit 0), 2026-01-09 is Friday (bit 4), 2026-01-11 is Sunday (bit 6).
  const weekSpine = buildTimeSpine("2026-01-05", "2026-01-11", "week");
  const weekOut = bucketDaily(
    new Map([
      ["2026-01-05", 10],
      ["2026-01-09", 20],
      ["2026-01-11", 30],
    ]),
    weekSpine,
    "week",
    "avg",
  );
  expect(weekOut.dayMasks).toEqual([(1 << 0) | (1 << 4) | (1 << 6)]);

  // Month grain supports full 31-day months (day 31 -> bit 30, non-negative int32).
  const monthSpine = buildTimeSpine("2026-01-01", "2026-01-31", "month");
  const monthOut = bucketDaily(
    new Map([
      ["2026-01-01", 10],
      ["2026-01-31", 30],
    ]),
    monthSpine,
    "month",
    "avg",
  );
  expect(monthOut.dayMasks).toEqual([(1 << 0) | (1 << 30)]);
  expect(monthOut.dayMasks![0]).toBeGreaterThan(0);
  expect(monthOut.dayMasks![0]).toBeLessThanOrEqual(0x7fffffff);
});
