import { expect, it } from "vite-plus/test";

import { seasonalGuideIntervals } from "./seasonal-guide-intervals";

it("recurs across the requested years and preserves the gap between guide months", () => {
  expect(
    seasonalGuideIntervals(
      [1, 2, 12],
      { from: "2027-12-01", to: "2028-02-28" },
      2026,
    ),
  ).toEqual([
    { start: "2027-12-01", end: "2027-12-31", confident: false },
    { start: "2028-01-01", end: "2028-02-29", confident: false },
  ]);
});

it("uses the current household year without date bounds and omits bands outside the window", () => {
  expect(seasonalGuideIntervals([1, 12], {}, 2026)).toEqual([
    { start: "2026-01-01", end: "2026-01-31", confident: false },
    { start: "2026-12-01", end: "2026-12-31", confident: false },
  ]);
  expect(
    seasonalGuideIntervals(
      [1, 12],
      { from: "2026-03-01", to: "2026-10-31" },
      2026,
    ),
  ).toEqual([]);
  expect(seasonalGuideIntervals([6], { from: "2028-05-01" }, 2026)).toEqual([
    { start: "2028-06-01", end: "2028-06-30", confident: false },
  ]);
});
