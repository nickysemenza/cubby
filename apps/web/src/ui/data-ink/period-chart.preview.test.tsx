import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { getInstanceByDom } from "echarts/core";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { importHorizonMarkArea, useChartTokens } from "~/lib/chart-theme";

import { TEST_CHART_TOKENS as tokens } from "./chart-tokens.fixtures";
import { EChart } from "./echarts";
import { PeriodChart } from "./period-chart";
import { SeriesCursorProvider } from "./series-cursor";
import { EChartSparkBars, EChartSparkLine } from "./spark-echarts";

it("locks a canvas reading from an SVG peer and releases it on Escape", async () => {
  const periods = ["May", "June", "July"];
  render(
    <SeriesCursorProvider periods={periods}>
      <div style={{ width: 360, height: 240 }}>
        <PeriodChart
          ariaLabel="Volume"
          periods={periods}
          describe={(index) => String(index + 1)}
          option={{
            animation: false,
            grid: { left: 0, right: 0, top: 0, bottom: 0 },
            xAxis: { type: "category", data: periods },
            yAxis: { type: "value" },
            series: [{ type: "bar", data: [1, 2, 3] }],
          }}
        />
      </div>
      <EChartSparkBars label="Orders" values={[1, 2, 3]} periods={periods} />
      <EChartSparkLine
        label="Trend"
        values={[3, 2, 1]}
        periods={periods}
        partialLast
      />
    </SeriesCursorProvider>,
  );
  // The first chart loads the renderer chunk on a cold browser.
  const plot = await screen.findByRole(
    "img",
    { name: "Volume" },
    { timeout: 5000 },
  );
  const spark = screen.getByRole("button", { name: /Orders/ });
  await waitFor(() => expect(plot.querySelector("canvas")).toBeTruthy());
  const chart = getInstanceByDom(plot);
  if (!chart) throw Error("Chart did not mount");
  const canvas = plot.querySelector("canvas");
  if (!canvas) throw Error("Missing canvas");
  const move = () => {
    const box = canvas.getBoundingClientRect();
    fireEvent.mouseMove(canvas, {
      clientX: box.left + box.width / 2,
      clientY: box.top + box.height / 2,
    });
  };
  move();
  await waitFor(() =>
    expect(spark.getAttribute("aria-label")).toContain("June"),
  );
  const line = screen.getByRole("button", { name: /Trend/ });
  const hairline = () => line.querySelector('svg path[stroke-opacity="0.4"]');
  await waitFor(() => expect(hairline()).toBeTruthy());
  const middle = hairline()?.getAttribute("d");
  spark.focus();
  await userEvent.keyboard("{Home}{Enter}");
  await waitFor(() =>
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toContain(
      "May",
    ),
  );
  await waitFor(() =>
    expect(chart.getOption().axisPointer).toMatchObject([
      { triggerOn: "none" },
    ]),
  );
  await waitFor(() =>
    expect(hairline()?.getAttribute("d")).not.toEqual(middle),
  );
  move();
  expect(spark.getAttribute("aria-label")).toContain("May");
  await userEvent.keyboard("{Escape}");
  await waitFor(() =>
    expect(spark.getAttribute("aria-label")).toContain("July"),
  );
  await waitFor(() => expect(hairline()).toBeNull());
  move();
  await waitFor(() =>
    expect(spark.getAttribute("aria-label")).toContain("June"),
  );
});

it("reports an inclusive brush range only on a chart that opts in", async () => {
  const ranges: number[][] = [];
  const chart = (brushSelect: boolean) => (
    <div style={{ width: 400, height: 200 }}>
      <EChart
        ariaLabel="Window"
        brushSelect={brushSelect}
        onBrushRange={(start, end) => ranges.push([start, end])}
        option={{
          animation: false,
          grid: { left: 0, right: 0, top: 0, bottom: 0 },
          xAxis: { type: "category", data: ["May", "June", "July", "August"] },
          yAxis: { type: "value" },
          series: [{ type: "bar", data: [1, 2, 3, 4] }],
        }}
      />
    </div>
  );
  const view = render(chart(false));
  const plot = await screen.findByRole("img", { name: "Window" });
  const drag = async () => {
    await waitFor(() => expect(plot.querySelector("canvas")).toBeTruthy());
    const canvas = plot.querySelector("canvas");
    if (!canvas) throw Error("Chart did not mount");
    const box = canvas.getBoundingClientRect();
    const pos = (fraction: number) => ({
      clientX: box.left + box.width * fraction,
      clientY: box.top + box.height / 2,
    });
    fireEvent.mouseDown(canvas, pos(0.35));
    fireEvent.mouseMove(canvas, pos(0.65));
    fireEvent.mouseUp(canvas, pos(0.65));
  };
  await drag();
  expect(ranges).toEqual([]);
  view.rerender(chart(true));
  await drag();
  await waitFor(() => expect(ranges).toEqual([[1, 2]]));
});

it("paints alternating hatch and paper inside the stale import horizon", async () => {
  render(
    <div style={{ width: 360, height: 180 }}>
      <EChart
        ariaLabel="Import boundary"
        option={{
          animation: false,
          grid: { left: 0, right: 0, top: 0, bottom: 0 },
          xAxis: {
            show: false,
            type: "category",
            boundaryGap: true,
            data: ["A", "B", "C"],
          },
          yAxis: { show: false, type: "value", min: 0, max: 2 },
          series: [
            {
              type: "line",
              symbol: "none",
              data: [1, 1, null],
              ...importHorizonMarkArea({
                boundaryKey: "C",
                label: "Imported B",
                tokens,
              }),
            },
          ],
        }}
      />
    </div>,
  );
  const plot = await screen.findByRole("img", { name: "Import boundary" });
  await waitFor(() => {
    const canvas = plot.querySelector("canvas");
    const context = canvas?.getContext("2d");
    if (!canvas || !context || !canvas.height)
      throw new Error("Missing canvas");
    const { data } = context.getImageData(
      Math.floor(canvas.width * 0.87),
      Math.floor(canvas.height * 0.72),
      Math.floor(canvas.width * 0.1),
      1,
    );
    const alpha = data.filter((_, i) => i % 4 === 3);
    expect(Math.max(...alpha) - Math.min(...alpha)).toBeGreaterThan(20);
  });
});

it("resolves distinct chart colors within one frame under reduced motion", () => {
  function Probe() {
    const ink = useChartTokens();
    return (
      <output>
        {ink.resolveColor("#ff0000")} / {ink.resolveColor("#0000ff")}
      </output>
    );
  }
  const style = document.createElement("style");
  style.textContent = "html > span { transition-duration: 0.01ms !important; }";
  document.head.append(style);
  try {
    render(<Probe />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "rgb(255, 0, 0) / rgb(0, 0, 255)",
    );
  } finally {
    style.remove();
  }
});
