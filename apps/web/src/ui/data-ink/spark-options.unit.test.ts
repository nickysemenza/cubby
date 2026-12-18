import { describe, expect, it } from "vite-plus/test";

import { TEST_CHART_TOKENS as tokens } from "./chart-tokens.fixtures";
import {
  bulletBarOption,
  bulletMax,
  outsideBand,
  rangePillOption,
  sparkBarsOption,
  sparkLineOption,
  trendColor,
} from "./spark-options";

type AnySeries = Record<string, unknown> & { id?: string; data?: unknown[] };

function series(option: unknown): AnySeries[] {
  return (option as { series: AnySeries[] }).series;
}

function byId(option: unknown, id: string) {
  return series(option).find((entry) => entry.id === id);
}

describe("sparkLineOption", () => {
  it("is frameless, silent and gaps missing buckets", () => {
    const option = sparkLineOption({ values: [1, null, 3], tokens });
    expect(option).toMatchObject({
      animation: false,
      grid: { left: 2, right: 2, top: 3, bottom: 3 },
      tooltip: { show: false },
    });
    expect(byId(option, "value")?.data).toEqual([1, null, 3]);
    expect(byId(option, "value")?.connectNulls).toBe(false);
    expect(byId(option, "dot")?.data?.at(-1)).toEqual({
      value: [2, 3],
      itemStyle: { opacity: 1 },
    });
  });

  it("dashes the partial tail and draws a ghost reference", () => {
    const option = sparkLineOption({
      values: [1, 2, 3],
      partialIndex: 2,
      reference: 2,
      tokens,
    });
    expect(byId(option, "value")?.data).toEqual([1, 2, null]);
    expect(byId(option, "partial")?.data).toEqual([null, 2, 3]);
    expect(byId(option, "reference")?.data).toEqual([2, 2, 2]);
  });

  it("follows the cursor with a hairline and a dot on that bucket", () => {
    const option = sparkLineOption({
      values: [1, 2, 3],
      scrubbable: true,
      tokens,
    });
    expect(series(option)[0]).toMatchObject({
      id: "dot",
      emphasis: { itemStyle: { opacity: 1 } },
    });
    expect(option.tooltip).toMatchObject({
      triggerOn: "none",
      showContent: false,
      axisPointer: { type: "line" },
    });
  });

  it("colors by direction under a polarity", () => {
    expect(trendColor([1, 3], "expense", tokens, "base")).toBe(
      tokens.destructive,
    );
    expect(trendColor([3, 1], "expense", tokens, "base")).toBe(tokens.positive);
    expect(trendColor([1, 3], "cashflow", tokens, "base")).toBe(
      tokens.positive,
    );
    expect(trendColor([1, 3], undefined, tokens, "base")).toBe("base");
    expect(trendColor([2, null, 2], "expense", tokens, "base")).toBe("base");
  });
});

describe("sparkBarsOption", () => {
  it("uses emphasis for the current bucket and keeps a zero line", () => {
    const option = sparkBarsOption({ values: [4, -2, null, 6], tokens });
    const bars = byId(option, "value") as unknown as {
      data: { value: number | null; itemStyle?: Record<string, unknown> }[];
      markLine: { data: { yAxis: number }[] };
    };
    expect(bars.data.map((bar) => bar.value)).toEqual([4, -2, null, 6]);
    expect(bars.data[0]?.itemStyle).toEqual({
      color: "var(--chart-1)",
      opacity: 0.45,
    });
    // A spend credit reads as good news.
    expect(bars.data[1]?.itemStyle?.color).toBe(tokens.positive);
    expect(bars.data[3]?.itemStyle).toEqual({
      color: "var(--chart-1)",
      opacity: 0.45,
    });
    expect(bars.markLine.data[0]?.yAxis).toBe(0);
  });

  it("outlines the partial bucket, follows the cursor and ticks the median", () => {
    const option = sparkBarsOption({
      values: [4, 5, 6],
      partialIndex: 2,
      p50: 5,
      polarity: "cashflow",
      tokens,
    });
    const bars = byId(option, "value") as AnySeries & {
      data: { itemStyle?: Record<string, unknown> }[];
      markLine: { data: { yAxis: number }[] };
    };
    expect(bars).toMatchObject({ emphasis: { itemStyle: { opacity: 1 } } });
    expect(bars.data[2]?.itemStyle).toMatchObject({
      color: tokens.card,
      borderColor: "var(--chart-1)",
      opacity: 0.55,
    });
    expect(bars.markLine.data.map((line) => line.yAxis)).toEqual([0, 5]);
  });
});

describe("bulletBarOption", () => {
  it("stacks a hatched committed segment after the actual with pace and target ticks", () => {
    const option = bulletBarOption({
      actual: 58,
      committed: 11,
      pace: 72,
      target: 100,
      tokens,
    });
    expect(byId(option, "actual")?.data).toEqual([58]);
    const committed = byId(option, "committed") as AnySeries & {
      itemStyle: { decal?: { symbol: string } };
    };
    expect(committed.data).toEqual([11]);
    expect(committed.itemStyle.decal?.symbol).toBe("rect");
    const ticks = (
      byId(option, "actual") as { markLine: { data: { xAxis: number }[] } }
    ).markLine.data;
    expect(ticks.map((tick) => tick.xAxis)).toEqual([72, 100]);
    expect((option as { xAxis: { max: number } }).xAxis.max).toBe(105);
  });

  it("never draws a negative fill and always has a positive axis", () => {
    expect(bulletMax({ actual: 0 })).toBe(1);
    expect(bulletMax({ actual: 10, max: 50 })).toBe(50);
    const option = bulletBarOption({ actual: -5, tokens });
    expect(byId(option, "actual")?.data).toEqual([0]);
  });
});

describe("rangePillOption", () => {
  it("shifts the track to the origin and places band, median and dot", () => {
    const option = rangePillOption({
      min: 10,
      max: 50,
      low: 20,
      high: 40,
      p50: 30,
      value: 25,
      tokens,
    });
    expect(byId(option, "track")?.data).toEqual([40]);
    expect(byId(option, "band-base")?.data).toEqual([10]);
    expect(byId(option, "band")?.data).toEqual([20]);
    const track = byId(option, "track") as {
      markLine: { data: { xAxis: number }[] };
    };
    expect(track.markLine.data).toEqual([{ xAxis: 20 }]);
    const dot = byId(option, "value") as AnySeries & {
      itemStyle: { color: string };
    };
    expect(dot.data).toEqual([[15, 0]]);
    expect(dot.itemStyle.color).toBe("var(--chart-1)");
  });

  it("turns the dot destructive outside the normal band and clamps to the track", () => {
    expect(outsideBand(60, 20, 40)).toBe(true);
    expect(outsideBand(10, 20, null)).toBe(true);
    expect(outsideBand(null, 20, 40)).toBe(false);
    const option = rangePillOption({
      min: 10,
      max: 50,
      low: 20,
      high: 40,
      value: 60,
      tokens,
    });
    const dot = byId(option, "value") as AnySeries & {
      itemStyle: { color: string };
    };
    expect(dot.data).toEqual([[40, 0]]);
    expect(dot.itemStyle.color).toBe(tokens.destructive);
  });

  it("survives a degenerate range", () => {
    const option = rangePillOption({ min: 5, max: 5, value: 5, tokens });
    expect(byId(option, "track")?.data).toEqual([1]);
    expect(byId(option, "band")).toBeUndefined();
  });
});
