import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import * as echart from "./echarts";
import { SeriesCursorProvider } from "./series-cursor";
import {
  EChartBulletBar,
  EChartRangePill,
  EChartSparkBars,
  EChartSparkLine,
} from "./spark-echarts";

const PERIODS = ["2026-01", "2026-02", "2026-03"];

type ChartProps = {
  option: { aria?: { enabled?: boolean } };
  renderer?: string;
  ariaLabel?: string;
  activeBucketIndex?: number | null;
};

function lastOptions(spy: {
  mock: { calls: readonly (readonly unknown[])[] };
}) {
  return spy.mock.calls.map(([props]) => props as ChartProps);
}

describe("ECharts micro-charts", () => {
  it("render on the SVG renderer and follow one shared cursor", () => {
    const spy = vi.spyOn(echart, "EChart").mockImplementation(() => <span />);
    render(
      <SeriesCursorProvider periods={PERIODS}>
        <EChartSparkBars
          values={[1, 2, 3]}
          periods={PERIODS}
          label="Synthetic bars"
          partialLast
        />
        <EChartSparkLine
          values={[1, null, 3]}
          periods={PERIODS}
          label="Synthetic line"
        />
      </SeriesCursorProvider>,
    );
    expect(lastOptions(spy).every((props) => props.renderer === "svg")).toBe(
      true,
    );
    expect(lastOptions(spy).map((props) => props.ariaLabel)).toEqual([
      "Synthetic bars",
      "Synthetic line",
    ]);
    expect(
      lastOptions(spy).every((props) => props.option.aria?.enabled === false),
    ).toBe(true);
    const bars = screen.getByRole("button", { name: /^Synthetic bars, / });
    fireEvent.keyDown(bars, { key: "Home" });
    const line = screen.getByRole("button", { name: /^Synthetic line, / });
    expect(line.getAttribute("aria-label")).toBe("Synthetic line, 2026-01, 1");
    const calls = lastOptions(spy);
    expect(calls.at(-1)?.activeBucketIndex).toBe(0);
    expect(calls.at(-1)?.option).toBe(calls[1]?.option);
    fireEvent.keyDown(bars, { key: "ArrowRight" });
    expect(line.getAttribute("aria-label")).toBe(
      "Synthetic line, 2026-02, no observation",
    );
    fireEvent.keyDown(bars, { key: "ArrowRight" });
    expect(bars.getAttribute("aria-label")).toBe(
      "Synthetic bars, 2026-03, 3 · partial",
    );
  });

  it("stay decorative without periods and label bullets and range pills as images", () => {
    const spy = vi.spyOn(echart, "EChart").mockImplementation(() => <span />);
    render(
      <>
        <EChartSparkLine values={[1, 2]} label="Decorative" />
        <EChartBulletBar
          actual={5}
          committed={2}
          pace={6}
          label="Synthetic pace"
        />
        <EChartRangePill
          min={0}
          max={10}
          low={2}
          high={6}
          value={8}
          label="Synthetic range"
        />
      </>,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Synthetic pace")).toBeTruthy();
    const pill = screen.getByText("Synthetic range").parentElement;
    expect(pill?.querySelector("[data-outside]")).not.toBeNull();
    expect(lastOptions(spy).map((props) => props.ariaLabel)).toEqual([
      "Decorative",
      "Synthetic pace",
      "Synthetic range",
    ]);
    expect(
      lastOptions(spy).every((props) => props.option.aria?.enabled === false),
    ).toBe(true);
  });
});
