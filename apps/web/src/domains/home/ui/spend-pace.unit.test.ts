import { expect, it } from "vite-plus/test";

import { getHomeAsOfWindow } from "./home-as-of-window";
import { spendPace } from "./spend-pace";

it("compares six complete household months through the same day and carries February forward", () => {
  const { spend } = getHomeAsOfWindow(new Date("2026-04-01T01:30:00Z"));
  expect(spend.filters).toEqual({
    dateFrom: "2025-09-01",
    dateTo: "2026-03-31",
  });
  const feb = { actual: 24, net: 24, count: 1, committed: 0, credits: 0 };
  const settled = { actual: 15, net: 15, count: 1, committed: 0, credits: 0 };
  const adjustment = { actual: 0, credits: 4, committed: 7, net: 3, count: 2 };
  const pace = spendPace(
    [
      { ...feb, month: "2026-02", daily: [{ ...feb, date: "2026-02-28" }] },
      {
        month: "2026-03",
        actual: 15,
        net: 18,
        credits: 4,
        committed: 7,
        count: 3,
        daily: [
          { ...settled, date: "2026-03-01" },
          { ...adjustment, date: "2026-03-31" },
        ],
      },
    ],
    spend,
  );
  expect(pace.reference?.slice(-5)).toEqual([0, 24, 24, 24, 24]);
  expect(pace.values.slice(-2)).toEqual([15, 18]);
  expect(pace).toMatchObject({
    expected: 24,
    settled: 11,
    committed: 7,
    priorMonths: 1,
    delta: -0.25,
  });
});

it("leaves the pace comparison absent without recorded prior months", () => {
  const { spend } = getHomeAsOfWindow(new Date("2026-01-02T21:00:00Z"));
  expect(spendPace([], spend)).toMatchObject({
    periods: ["2026-01-01", "2026-01-02"],
    values: [0, 0],
    reference: null,
    expected: null,
    delta: null,
  });
});
