import type { PlotQueryOutput, PlotSeriesOut } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { trimLeadingEmptyBuckets } from "./engine";

function makeBucket(month: string): PlotQueryOutput["buckets"][number] {
  return {
    key: month,
    label: month,
    start: `${month}-01`,
    end: `${month}-28`,
    isPartial: false,
  };
}

function makeSeries(
  overrides: Partial<PlotSeriesOut> & { values: Array<number | null> },
): PlotSeriesOut {
  return {
    id: "s0",
    requestId: "s0",
    metric: "spending_net",
    label: "Net spend",
    unit: "currency_cents",
    aggregation: "sum",
    missingPolicy: "zero",
    colorToken: "var(--chart-1)",
    pattern: null,
    breakdownKey: null,
    breakdownLabel: null,
    emoji: null,
    isRemainder: false,
    drillFilter: null,
    total: 100,
    compareTotal: null,
    count: 1,
    compareValues: null,
    meta: undefined,
    ...overrides,
  };
}

describe("trimLeadingEmptyBuckets", () => {
  it("trims leading zero buckets for zero-filled metrics and advances dateFrom", () => {
    const buckets = [
      makeBucket("2020-01"),
      makeBucket("2020-02"),
      makeBucket("2020-03"),
      makeBucket("2020-04"),
    ];
    const series = [
      makeSeries({
        missingPolicy: "zero",
        values: [0, 0, 5000, 0],
        compareValues: [10, 20, 30, 40],
      }),
    ];

    const res = trimLeadingEmptyBuckets({
      buckets,
      series,
      dateFrom: "2020-01-01",
    });

    expect(res.trimmedCount).toBe(2);
    expect(res.dateFrom).toBe("2020-03-01");
    expect(res.buckets.map((b) => b.key)).toEqual(["2020-03", "2020-04"]);
    expect(res.series[0]?.values).toEqual([5000, 0]);
    expect(res.series[0]?.compareValues).toEqual([30, 40]);
  });

  it("keeps leading zero for gap-policy metrics where 0 is a valid reading", () => {
    const buckets = [makeBucket("2020-01"), makeBucket("2020-02")];
    const series = [
      makeSeries({
        metric: "coaching_trend_weight",
        unit: "kilograms",
        aggregation: "avg",
        missingPolicy: "gap",
        values: [null, 0],
      }),
    ];

    const res = trimLeadingEmptyBuckets({
      buckets,
      series,
      dateFrom: "2020-01-01",
    });

    expect(res.trimmedCount).toBe(1);
    expect(res.dateFrom).toBe("2020-02-01");
    expect(res.series[0]?.values).toEqual([0]);
  });

  it("leaves buckets untouched when all values are empty", () => {
    const buckets = [makeBucket("2020-01"), makeBucket("2020-02")];
    const series = [makeSeries({ missingPolicy: "zero", values: [0, 0] })];

    const res = trimLeadingEmptyBuckets({
      buckets,
      series,
      dateFrom: "2020-01-01",
    });

    expect(res.trimmedCount).toBe(0);
    expect(res.dateFrom).toBe("2020-01-01");
    expect(res.buckets.length).toBe(2);
  });
});
