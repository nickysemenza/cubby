import { describe, expect, it } from "vite-plus/test";

import { TEST_CHART_TOKENS as tokens } from "./chart-tokens.fixtures";
import {
  rankMovers,
  signed,
  slopeDeltaPct,
  slopeOption,
  slopeText,
  waterfallBars,
  waterfallOption,
} from "./comparison-options";

const fmt = (value: number) => "$" + value;

describe("waterfall", () => {
  const steps = [
    { key: "income", label: "Income", value: 100 },
    { key: "fixed", label: "Fixed", value: -40 },
    { key: "living", label: "Living", value: -80 },
    { key: "net", label: "Net", value: 0, total: true },
  ];

  it("floats each step from the running total and stands totals on zero", () => {
    expect(waterfallBars(steps)).toEqual([
      {
        key: "income",
        label: "Income",
        kind: "up",
        change: 100,
        start: 0,
        end: 100,
        low: 0,
        high: 100,
      },
      {
        key: "fixed",
        label: "Fixed",
        kind: "down",
        change: -40,
        start: 100,
        end: 60,
        low: 60,
        high: 100,
      },
      {
        key: "living",
        label: "Living",
        kind: "down",
        change: -80,
        start: 60,
        end: -20,
        low: -20,
        high: 60,
      },
      {
        key: "net",
        label: "Net",
        kind: "total",
        change: -20,
        start: 0,
        end: -20,
        low: -20,
        high: 0,
      },
    ]);
  });

  it("stacks a transparent base under colored spans with connectors and a zero line", () => {
    const option = waterfallOption({ steps, tokens, formatValue: fmt }) as {
      series: {
        id: string;
        stackStrategy: string;
        data: unknown[];
        markLine: { data: unknown[]; lineStyle?: { color: string } };
        label?: { formatter: (params: { dataIndex: number }) => string };
      }[];
      tooltip: { trigger: string };
    };
    const [base, step] = option.series;
    expect(base?.data).toEqual([0, 60, -20, -20]);
    expect(base?.stackStrategy).toBe("all");
    expect(step?.data).toEqual([
      expect.objectContaining({
        value: 100,
        itemStyle: expect.objectContaining({ color: tokens.positive }),
      }),
      expect.objectContaining({
        value: 40,
        itemStyle: expect.objectContaining({ color: tokens.destructive }),
      }),
      expect.objectContaining({ value: 80 }),
      expect.objectContaining({
        value: 20,
        itemStyle: expect.objectContaining({ color: "var(--chart-1)" }),
      }),
    ]);
    expect(base?.markLine.data).toEqual([
      [{ coord: [0, 100] }, { coord: [1, 100] }],
      [{ coord: [1, 60] }, { coord: [2, 60] }],
      [{ coord: [2, -20] }, { coord: [3, -20] }],
    ]);
    expect(step?.markLine.data).toEqual([{ yAxis: 0 }]);
    expect(step?.label?.formatter({ dataIndex: 1 })).toBe("\u2212$40");
    expect(option.tooltip.trigger).toBe("axis");
  });

  it("signs figures with a true minus", () => {
    expect(signed(5, fmt)).toBe("+$5");
    expect(signed(-5, fmt)).toBe("\u2212$5");
    expect(signed(0, fmt)).toBe("$0");
  });
});

describe("slope", () => {
  const items = [
    { key: "a", label: "Alpha", prior: 100, current: 150 },
    { key: "b", label: "Beta", prior: 200, current: 190 },
    { key: "c", label: "Gamma", prior: 0, current: 30 },
  ];

  it("ranks movers by absolute change and states the change", () => {
    expect(rankMovers(items).map((item) => item.key)).toEqual(["a", "c", "b"]);
    expect(slopeDeltaPct(items[0]!)).toBe(50);
    expect(slopeDeltaPct(items[2]!)).toBeNull();
    expect(slopeText(items[1]!, fmt)).toBe("Beta: $200 \u2192 $190 (\u22125%)");
    expect(slopeText(items[2]!, fmt)).toBe("Gamma: $0 \u2192 $30 (new)");
  });

  it("draws one two-point line per mover, colored by direction, heavier when steep", () => {
    const option = slopeOption({
      items,
      tokens,
      priorLabel: "Q3",
      currentLabel: "Q4",
      formatValue: fmt,
    }) as {
      xAxis: { data: string[] };
      series: {
        id: string;
        data: number[];
        lineStyle: { color: string; width: number; opacity: number };
        endLabel: { formatter: () => string };
      }[];
    };
    expect(option.xAxis.data).toEqual(["Q3", "Q4"]);
    const [a, b] = option.series;
    expect(a?.data).toEqual([100, 150]);
    expect(a?.lineStyle.color).toBe(tokens.destructive);
    expect(a?.lineStyle.width).toBe(2.5);
    expect(b?.lineStyle.color).toBe(tokens.positive);
    expect(b?.lineStyle.width).toBe(1.5);
    expect(a?.endLabel.formatter()).toBe("$150 (+50%)");
  });

  it("dims every mover but the active one", () => {
    const option = slopeOption({
      items,
      tokens,
      priorLabel: "Q3",
      currentLabel: "Q4",
      formatValue: fmt,
      activeKey: "b",
    }) as { series: { id: string; lineStyle: { opacity: number } }[] };
    expect(option.series.map((entry) => entry.lineStyle.opacity)).toEqual([
      0.25, 1, 0.25,
    ]);
  });
});
