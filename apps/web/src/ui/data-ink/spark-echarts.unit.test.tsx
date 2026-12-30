import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import * as echart from "./echarts";
import { SeriesCursorProvider } from "./series-cursor";
import {
  EChartBulletBar,
  EChartRangePill,
  EChartSparkBars,
  EChartSparkLine,
  SparkStrip,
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

  it("shows a floating readout pill when standalone and omits it inside a shared cursor provider", () => {
    vi.spyOn(echart, "EChart").mockImplementation(() => <span />);
    const { container } = render(
      <EChartSparkBars
        values={[2, 18, 1]}
        periods={["Dec 1", "Dec 2", "Dec 3"]}
        label="Daily searches"
        describe={(i) => `Day ${i + 1}: ${[2, 18, 1][i]} searches`}
      />,
    );
    const button = screen.getByRole("button", { name: /^Daily searches, / });
    expect(container.querySelector('[data-slot="spark-popover"]')).toBeNull();

    fireEvent.keyDown(button, { key: "Home" });
    expect(
      container.querySelector('[data-slot="spark-popover"]')?.textContent,
    ).toBe("Day 1: 2 searches");
    expect(
      container.querySelector('[data-slot="spark-cursor-line"]'),
    ).not.toBeNull();

    fireEvent.click(button);
    expect(
      container
        .querySelector('[data-slot="spark-popover"]')
        ?.hasAttribute("data-locked"),
    ).toBe(true);

    fireEvent.keyDown(button, { key: "Escape" });
    expect(container.querySelector('[data-slot="spark-popover"]')).toBeNull();
  });

  it("renders inline header summary, live scrub readout, lock unlock, and edge axis labels on SparkStrip", () => {
    vi.spyOn(echart, "EChart").mockImplementation(() => <span />);
    const days = [
      "Dec 1",
      "Dec 2",
      "Dec 3",
      "Dec 4",
      "Dec 5",
      "Dec 6",
      "Dec 7",
    ];
    const values = [2, 18, 1, 0, 0, 0, 3];
    const { container } = render(
      <SparkStrip
        caption="Searches a day"
        values={values}
        periods={days}
        label="Searches a day, last 7 days"
        summary="24 searches in 7d"
        averageSuffix="/d"
        describe={(i) => `${days[i]}: ${values[i]} searches`}
        partialLast
        partialEndLabel="Today"
      />,
    );

    expect(
      container.querySelector('[data-slot="spark-strip-summary"]')?.textContent,
    ).toBe("24 searches in 7d");
    expect(
      container.querySelector('[data-slot="spark-strip-meta"]')?.textContent,
    ).toBe("peak 18 · avg 3.5/d");
    expect(
      container.querySelector('[data-slot="spark-strip-axis"]')?.textContent,
    ).toBe("Dec 1Dec 4Today");

    const scrub = screen.getByRole("button", { name: /^Searches a day/ });
    fireEvent.keyDown(scrub, { key: "Home" });
    fireEvent.keyDown(scrub, { key: "ArrowRight" });
    expect(
      container.querySelector('[data-slot="spark-strip-readout"]')?.textContent,
    ).toBe("Dec 2: 18 searches");
    expect(container.querySelector('[data-slot="spark-popover"]')).toBeNull();

    fireEvent.click(scrub);
    const unlock = screen.getByRole("button", { name: "Locked · Esc" });
    fireEvent.click(unlock);
    expect(
      container.querySelector('[data-slot="spark-strip-summary"]')?.textContent,
    ).toBe("24 searches in 7d");
  });
});
