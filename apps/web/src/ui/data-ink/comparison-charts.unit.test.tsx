import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import * as echart from "./echarts";
import { SlopeChart } from "./slope-chart";
import { WaterfallChart } from "./waterfall-chart";

const fmt = (value: number) => "$" + value;

describe("WaterfallChart", () => {
  it("states the net idle and each step while scrubbing by keyboard", () => {
    const spy = vi.spyOn(echart, "EChart").mockImplementation(() => <span />);
    const onSelectStep = vi.fn();
    render(
      <WaterfallChart
        ariaLabel="Synthetic bridge"
        formatValue={fmt}
        onSelectStep={onSelectStep}
        steps={[
          { key: "in", label: "Income", value: 100 },
          { key: "out", label: "Living", value: -30 },
          { key: "net", label: "Net", value: 0, total: true },
        ]}
      />,
    );
    const range = screen.getByRole("slider", { name: "Synthetic bridge" });
    expect(range.getAttribute("aria-valuetext")).toBe("Net +$70");
    fireEvent.keyDown(range, { key: "Home" });
    expect(range.getAttribute("aria-valuetext")).toBe(
      "Income +$100, running $100",
    );
    fireEvent.keyDown(range, { key: "ArrowRight" });
    expect(range.getAttribute("aria-valuetext")).toBe(
      "Living \u2212$30, running $70",
    );
    const props = spy.mock.calls.at(-1)?.[0] as {
      activeBucketIndex?: number | null;
    };
    expect(props.activeBucketIndex).toBe(1);
    fireEvent.keyDown(range, { key: "Enter" });
    expect(range.getAttribute("aria-valuetext")).toBe(
      "Living \u2212$30, running $70, locked",
    );
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    expect(range.getAttribute("aria-valuetext")).toBe("Net +$70");
  });
});

describe("SlopeChart", () => {
  it("names the biggest move idle and steps movers steepest first", () => {
    vi.spyOn(echart, "EChart").mockImplementation(() => <span />);
    render(
      <SlopeChart
        ariaLabel="Synthetic movers"
        priorLabel="Q3"
        currentLabel="Q4"
        formatValue={fmt}
        items={[
          { key: "a", label: "Alpha", prior: 10, current: 12 },
          { key: "b", label: "Beta", prior: 50, current: 20 },
        ]}
      />,
    );
    const range = screen.getByRole("slider", { name: "Synthetic movers" });
    expect(range.getAttribute("aria-valuetext")).toBe(
      "Biggest move: Beta: $50 \u2192 $20 (\u221260%)",
    );
    fireEvent.keyDown(range, { key: "End" });
    expect(range.getAttribute("aria-valuetext")).toBe(
      "Alpha: $10 \u2192 $12 (+20%)",
    );
    fireEvent.keyDown(range, { key: "Escape" });
    expect(range.getAttribute("aria-valuetext")).toContain("Biggest move");
  });
});
