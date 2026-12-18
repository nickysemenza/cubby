import { describe, expect, it } from "vite-plus/test";

import { fillMonths } from "./month-cohorts";

// Failure modes: a month with nothing added drops out (bars shift onto the
// wrong month), the year rollover breaks, or the strip stops short of today.
describe("fillMonths", () => {
  it("fills empty months across a year boundary through the current month", () => {
    const filled = fillMonths(
      [
        { month: "2029-12", n: 2 },
        { month: "2029-11", n: 1 },
        { month: "2030-02", n: 4 },
      ],
      "2030-03",
    );
    expect(filled.months).toEqual([
      "2029-11",
      "2029-12",
      "2030-01",
      "2030-02",
      "2030-03",
    ]);
    expect(filled.rows.map((row) => row?.n ?? null)).toEqual([
      1,
      2,
      null,
      4,
      null,
    ]);
  });

  it("returns nothing for an empty collection", () => {
    expect(fillMonths([], "2030-03")).toEqual({ months: [], rows: [] });
  });
});
