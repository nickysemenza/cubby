import { describe, expect, it } from "vite-plus/test";

import { TEST_CHART_TOKENS as tokens } from "~/ui/data-ink/chart-tokens.fixtures";

import {
  bandSeries,
  crossesZero,
  endValueLabel,
  importHorizonMarkArea,
  orchardAxisPointer,
  PARTIAL_LINE_DASH,
  silentAxisTooltip,
  splitPartialLineSeries,
  tooltipRowsHtml,
  zeroLine,
} from "./chart-theme";

describe("Orchard precision helpers", () => {
  it("detects a range that needs a zero line", () => {
    expect(crossesZero([3, 5, null, 8])).toBe(false);
    expect(crossesZero([3, -1])).toBe(true);
    expect(crossesZero([-3, -1])).toBe(true);
    expect(crossesZero([0, Number.NaN, null])).toBe(false);
  });

  it("draws a silent solid hairline at zero", () => {
    const line = zeroLine(tokens);
    expect(line).toMatchObject({
      silent: true,
      symbol: "none",
      label: { show: false },
      lineStyle: { color: "var(--hairline-strong)", width: 1, type: "solid" },
      data: [{ yAxis: 0 }],
    });
  });

  it("builds a band as an invisible base plus a filled span, gapping missing edges", () => {
    const [base, span] = bandSeries({
      name: "p50–p90",
      low: [2, null, 5, 7],
      high: [6, 4, null, 6],
      color: "var(--chart-6)",
      tokens,
    });
    expect(base?.data).toEqual([2, null, null, 6]);
    expect(span?.data).toEqual([4, null, null, 1]);
    expect(base?.stack).toBe(span?.stack);
    expect(base?.lineStyle).toEqual({ opacity: 0 });
    expect(span?.areaStyle).toEqual({ color: "var(--chart-6)", opacity: 0.16 });
    expect(span?.silent).toBe(true);
  });

  it("hatches the unimported horizon and labels its boundary", () => {
    const horizon = importHorizonMarkArea({
      boundaryKey: "2026-12-15",
      lastKey: "2026-12-31",
      label: "Imported Dec 15",
      tokens,
    });
    expect(horizon.markArea.data).toEqual([
      [{ xAxis: "2026-12-15" }, { xAxis: "2026-12-31" }],
    ]);
    expect(horizon.markArea.itemStyle.decal).toMatchObject({
      symbol: "rect",
      color: tokens.mutedForeground,
    });
    expect(horizon.markLine.data).toEqual([{ xAxis: "2026-12-15" }]);
    expect(horizon.markLine.label.formatter).toBe("Imported Dec 15");
    expect(horizon.markLine.label.fontFamily).toBe(tokens.fontMono);
  });

  it("uses a 40% solid crosshair with mono value pills", () => {
    const pointer = orchardAxisPointer(tokens);
    expect(pointer.lineStyle).toMatchObject({
      color: tokens.foregroundStrong,
      opacity: 0.4,
      type: "solid",
    });
    expect(pointer.label).toMatchObject({
      backgroundColor: tokens.card,
      borderColor: tokens.border,
      borderWidth: 1,
      fontFamily: tokens.fontMono,
      fontSize: 10,
    });
    const tooltip = silentAxisTooltip(tokens);
    expect(tooltip.trigger).toBe("axis");
    expect(tooltip.showContent).toBe(false);
    expect(tooltip.axisPointer).toEqual(orchardAxisPointer(tokens));
  });

  it("formats the latest value in an end label pill", () => {
    const label = endValueLabel(
      tokens,
      (value) => "$" + value,
      "var(--chart-1)",
    );
    expect(label.formatter({ value: 42 })).toBe("$42");
    expect(label.formatter({ value: ["2026-12", 7] })).toBe("$7");
    expect(label.formatter({ value: null })).toBe("");
    expect(label.backgroundColor).toBe("var(--chart-1)");
  });

  it("dashes the segment into a partial bucket and keeps settled segments solid", () => {
    const [settled, partial] = splitPartialLineSeries([1, 2, 3, 4], 3, {
      id: "net",
      type: "line",
      lineStyle: { width: 2 },
    });
    expect(settled?.data).toEqual([1, 2, 3, null]);
    expect(settled?.id).toBe("net");
    expect(partial?.data).toEqual([null, null, 3, 4]);
    expect(partial?.id).toBe("net:partial");
    expect(partial?.lineStyle).toEqual({ width: 2, type: PARTIAL_LINE_DASH });
  });

  it("leaves a line whole without a partial bucket and fully dashed when the first is partial", () => {
    const whole = splitPartialLineSeries([1, null, 3], null, { id: "a" });
    expect(whole).toEqual([{ id: "a", data: [1, null, 3] }]);
    const allPartial = splitPartialLineSeries([1, 2], 0, { id: "a" });
    expect(allPartial).toHaveLength(1);
    expect(allPartial[0]?.id).toBe("a:partial");
    expect(allPartial[0]?.data).toEqual([1, 2]);
  });

  it("escapes every tooltip row string", () => {
    const html = tooltipRowsHtml(
      "<b>Synthetic</b>",
      [
        { label: "A & B", value: "$1", color: "rgb(1, 2, 3)", detail: "50%" },
        { label: '"quoted"', value: "<2>", pattern: "hatch", color: "red" },
      ],
      tokens,
    );
    expect(html).toContain("&lt;b&gt;Synthetic&lt;/b&gt;");
    expect(html).toContain("A &amp; B");
    expect(html).toContain("&quot;quoted&quot;");
    expect(html).toContain("&lt;2&gt;");
    expect(html).toContain("repeating-linear-gradient");
    expect(html).not.toContain("<b>");
  });
});
