import type { PlotBucket } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { personalNormal, weekVsMonth } from "./health-normals";

function days(count: number, partialLast = false): PlotBucket[] {
  return Array.from({ length: count }, (_, i) => {
    const key = `d${i}`;
    return {
      key,
      label: key,
      start: key,
      end: key,
      isPartial: partialLast && i === count - 1,
    };
  });
}

describe("health normals", () => {
  it("compares the last settled week with the last settled month", () => {
    const buckets = days(31, true);
    // 23 settled days at 10, then 7 settled days at 17, then a partial day.
    const values = [
      ...Array.from({ length: 23 }, () => 10),
      ...Array.from({ length: 7 }, () => 17),
      999,
    ];
    const change = weekVsMonth(values, buckets);
    expect(change?.week).toBe(17);
    expect(change?.month).toBeCloseTo((23 * 10 + 7 * 17) / 30);
  });

  it("stays silent on a short window or thin readings", () => {
    expect(weekVsMonth([1, 2, 3], days(3))).toBeNull();
    const sparse = Array.from({ length: 30 }, (_, i) =>
      i % 5 === 0 ? 4 : null,
    );
    expect(weekVsMonth(sparse, days(30))).toBeNull();
  });

  it("bands the middle half of the last 30 readings", () => {
    const values = Array.from({ length: 30 }, (_, i) => i + 1);
    const normal = personalNormal(values, days(30));
    expect(normal).toMatchObject({ min: 1, max: 30, latest: 30, count: 30 });
    expect(normal?.p50).toBeCloseTo(15.5);
    expect(normal?.low).toBeCloseTo(8.25);
    expect(normal?.high).toBeCloseTo(22.75);
  });
});
