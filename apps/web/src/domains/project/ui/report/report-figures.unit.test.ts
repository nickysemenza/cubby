import { describe, expect, it } from "vite-plus/test";

import {
  axisPosition,
  bucketSums,
  hireOutRows,
  reportBuckets,
} from "./report-figures";

const months = ["2029-11", "2029-12", "2030-01", "2030-02", "2030-03"];
const values = [1, 2, 4, 8, 16];

describe("report time axis", () => {
  it("folds spend outside the phases into edge columns without losing any", () => {
    const buckets = reportBuckets(months, {
      start: "2030-01-10",
      end: "2030-02-20",
    });
    expect(buckets.map(({ label }) => label)).toEqual([
      "Before",
      "Jan",
      "Feb",
      "After",
    ]);
    expect(bucketSums(buckets, months, values)).toEqual([3, 4, 8, 16]);
    expect(axisPosition(buckets, "2030-02-01")).toBe(50);
  });

  it("uses quarters, then years, as a project runs longer", () => {
    const long = (end: string) => reportBuckets(["2020-02", end], null);
    expect(long("2021-12")[0]?.label).toBe("Q1 ’20");
    expect(long("2026-01").map(({ label }) => label)).toEqual([
      "2020",
      "2021",
      "2022",
      "2023",
      "2024",
      "2025",
      "2026",
    ]);
  });
});

it("adds the hired-out rows up to the compared totals", () => {
  const range = (likely: number) => ({ low: likely, likely, high: likely });
  const trade = (label: string, net: number, likely: number) => ({
    trade: null,
    label,
    materials: net,
    services: 0,
    tools: 0,
    net,
    byMonth: [],
    undated: 0,
    topVendor: null,
    handsOff: range(likely),
  });
  const rows = hireOutRows({
    trades: Array.from({ length: 8 }, (_, at) => trade(`T${at}`, 10, 20 + at)),
    comparison: {
      lines: range(188),
      passThrough: 50,
      tools: 0,
      paid: 130,
      direct: range(238),
      gcMarkup: range(30),
      withGc: range(268),
      savedAfterTools: range(108),
      savedBeforeTools: range(108),
      uncovered: [],
    },
  });
  expect(rows.map(({ label }) => label)).toEqual([
    "T7",
    "T6",
    "T5",
    "T4",
    "T3",
    "T2",
    "Everything else",
  ]);
  expect(rows.reduce((sum, { paid }) => sum + paid, 0)).toBe(130);
  expect(rows.reduce((sum, { hired }) => sum + hired, 0)).toBe(238);
});
