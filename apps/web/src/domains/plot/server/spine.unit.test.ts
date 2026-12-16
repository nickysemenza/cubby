import { describe, expect, it } from "vite-plus/test";

import {
  bucketKeyForDate,
  buildTimeSpine,
  computeCompareRange,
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

  it("keeps the latest buckets when truncated and clamps effectiveDateFrom", () => {
    const spine = buildTimeSpine(
      "2020-01-01",
      "2026-12-31",
      "day",
      "2026-12-31",
    );
    expect(spine.truncated).toBe(true);
    expect(spine.buckets.length).toBe(731);
    expect(spine.buckets.at(-1)?.key).toBe("2026-12-31");
    expect(spine.effectiveDateFrom).toBe(spine.buckets[0]!.start);
    expect(spine.effectiveDateTo).toBe("2026-12-31");
  });
});
