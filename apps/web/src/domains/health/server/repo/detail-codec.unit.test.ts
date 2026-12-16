import { describe, expect, it } from "vite-plus/test";

import { joinDetail, splitDetail } from "./detail-codec";

const row = {
  start: new Date("2026-01-01T18:00:00.250Z"),
  end: new Date("2026-01-01T18:00:05.000Z"),
  value: 71.5,
};
const statistics = {
  average: 71.5,
  max: 71.5,
  min: 71.5,
  mostRecent: 71.5,
  mostRecentEnd: "2026-01-01T18:00:05.000Z",
  mostRecentStart: "2026-01-01T18:00:00.250Z",
};
const origin = {
  aggregationStyle: "discrete",
  device: { manufacturer: "Example", name: "Watch" },
  preferredUnit: "kg",
  sampleType: "HKQuantityTypeIdentifierExample",
  sourceRevision: { bundleIdentifier: "com.example", version: "1" },
};
const json = (fields: Record<string, unknown>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
  );

describe("Health detail storage", () => {
  it.each([
    ["one reading", { count: 1, discreteStatistics: statistics }, null],
    ["a total", { count: 1, cumulativeSum: 71.5 }, null],
    ["metadata", { count: 1, metadata: { context: 1 } }, ["metadata"]],
    [
      "a range and a series",
      {
        count: 2,
        discreteStatistics: { ...statistics, max: 80 },
        series: [{ value: 63 }, { value: 80 }],
      },
      ["count", "discreteStatistics", "series"],
    ],
    ["a total that differs", { cumulativeSum: 71 }, ["cumulativeSum"]],
    ["an unknown field", { future: [null, "é/ "] }, ["future"]],
  ])("keeps only what is new for %s", (_name, fields, kept) => {
    const detail = json({ ...origin, ...fields });
    const stored = splitDetail(row, detail);
    expect(stored.envelope).toBe(json(origin));
    expect(stored.extra ? Object.keys(JSON.parse(stored.extra)) : null).toEqual(
      kept,
    );
    expect(joinDetail({ ...row, ...stored })).toBe(detail);
  });

  it.each([
    ["text that is not JSON", "not json"],
    ["an array", "[1]"],
    ["unsorted keys", '{"b":1,"a":2}'],
    ["a number JavaScript would rewrite", '{"cumulativeSum":7.15e+01}'],
    ["an integer past the safe range", '{"a":12345678901234567890}'],
    ["duplicate keys", '{"a":1,"a":2}'],
  ])("keeps %s whole", (_name, detail) => {
    const stored = splitDetail(row, detail);
    expect(stored).toEqual({ envelope: "{}", flags: 1, extra: detail });
    expect(joinDetail({ ...row, ...stored })).toBe(detail);
  });

  it("does not treat a missing value as a copied total", () => {
    const empty = { ...row, value: null };
    const detail = '{"cumulativeSum":null}';
    const stored = splitDetail(empty, detail);
    expect(stored.extra).toBe(detail);
    expect(joinDetail({ ...empty, ...stored })).toBe(detail);
  });
});
