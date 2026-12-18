import type { PlotBucket, PlotQueryOutput } from "@cubby/schemas/plot";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vite-plus/test";
import { userEvent, page } from "vite-plus/test/browser";

import { PlotCanvas } from "./plot-canvas";
import { data, series } from "./plot-readout.fixtures";

it("keeps the Spending inspector on the locked bucket and drops the split on mobile", async () => {
  await page.viewport(780, 800);
  render(
    <PlotCanvas
      title="Spending"
      layout="breakdown"
      data={data([series({})])}
      sideBreakdown
    />,
  );
  const slider = await screen.findByRole("slider", { name: "Spending period" });
  const plot = await screen.findByRole(
    "img",
    { name: "Spending" },
    { timeout: 5000 },
  );
  await waitFor(() => expect(plot.querySelector("canvas")).toBeTruthy());
  slider.focus();
  await userEvent.keyboard("{Home}{Enter}");
  await waitFor(() =>
    expect(slider.getAttribute("aria-valuetext")).toContain("locked"),
  );
  const side = screen.getByRole("region", { name: "Breakdown for 2030-01" });
  expect(side).toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(side.getAttribute("aria-label")).toBe("Breakdown for the window");
  await page.viewport(779, 850);
  await waitFor(() => expect(side).not.toBeVisible());
});

it("maps an Explore drag to the buckets on screen", async () => {
  await page.viewport(970, 780);
  const ranges: string[][] = [];
  render(
    <PlotCanvas
      title="Explore"
      layout="breakdown"
      data={data([series({})])}
      onBrushRange={(a, b) => ranges.push([a.key, b.key])}
    />,
  );
  const plot = await screen.findByRole("img", { name: "Explore" });
  await waitFor(() => expect(plot.querySelector("canvas")).toBeTruthy());
  const canvas = plot.querySelector("canvas")!;
  const box = canvas.getBoundingClientRect();
  const position = (fraction: number) => ({
    clientX: box.left + box.width * fraction,
    clientY: box.top + box.height / 2,
  });
  fireEvent.mouseDown(canvas, position(0.44));
  fireEvent.mouseMove(canvas, position(0.92));
  fireEvent.mouseUp(canvas, position(0.92));
  await waitFor(() => expect(ranges).toEqual([["2030-02", "2030-03"]]));
});

function dailyBuckets(count: number, partialLast = false): PlotBucket[] {
  return Array.from({ length: count }, (_, i) => {
    const day = String(i + 1).padStart(2, "0");
    return {
      key: `2030-01-${day}`,
      label: `Jan ${i + 1}`,
      start: `2030-01-${day}`,
      end: `2030-01-${day}`,
      isPartial: partialLast && i === count - 1,
    };
  });
}

it("renders Relationship mode with lag, change toggle, OLS fit, stats, and exclusions", async () => {
  await page.viewport(1024, 900);
  const buckets = dailyBuckets(8, true);
  const sleep = series({
    id: "sleep",
    metric: "health.sleep_duration",
    label: "Sleep",
    unit: "hours",
    missingPolicy: "gap",
    aggregation: "avg",
    additive: false,
    countNoun: ["night", "nights"],
    breakdownKey: null,
    breakdownLabel: null,
    values: [6.5, 7.0, null, 7.5, 8.0, 6.8, 7.4, 7.2],
    total: 7.2,
    count: 7,
  });
  const weight = series({
    id: "weight",
    requestId: "r1",
    metric: "coaching.scale_weight",
    label: "Scale weight",
    unit: "pounds",
    missingPolicy: "gap",
    aggregation: "avg",
    additive: false,
    countNoun: ["weigh-in", "weigh-ins"],
    breakdownKey: null,
    breakdownLabel: null,
    values: [162.0, 161.6, 161.5, 161.1, 160.8, 161.8, 161.2, 161.0],
    total: 161.3,
    count: 8,
  });
  const payload: PlotQueryOutput = {
    dateFrom: "2030-01-01",
    dateTo: "2030-01-08",
    granularity: "day",
    compare: "none",
    compareRange: null,
    buckets,
    series: [weight, sleep],
    warnings: [],
  };

  render(
    <PlotCanvas
      title="Sleep vs Weight"
      layout="scatter"
      data={payload}
      relationshipContext={{ memberLabel: "Member A", dateBasis: "Wake date" }}
    />,
  );

  // Defaults to Sleep (X) vs Scale weight (Y) with partial excluded -> 6 of 8 pairs
  expect(await screen.findByText(/Same day \(no lag\)/)).toBeVisible();
  expect(screen.getByText(/Member A · Wake date/)).toBeVisible();
  expect(screen.getByText(/6 \/ 8 pairs/)).toBeVisible();
  expect(screen.getByText(/Excluded:/)).toBeVisible();

  // Increase lag and verify plain-language lag direction updates
  await userEvent.click(screen.getByRole("button", { name: "Increase lag" }));
  expect(
    await screen.findByText(/Sleep leads Scale weight by 1 day/),
  ).toBeVisible();

  // Toggle OLS fit on
  const fitBtn = screen.getByRole("button", { name: "Show OLS fit" });
  await userEvent.click(fitBtn);
  expect(
    await screen.findByRole("button", { name: "Hide OLS fit" }),
  ).toBeVisible();

  // Switch to Change vs change
  await userEvent.click(screen.getByText("Change vs change"));
  expect(screen.getByText("Included-pair marginals")).toBeVisible();
});

it("shows explicit focus range banner with out-of-bounds count and return to full range", async () => {
  await page.viewport(960, 800);
  const buckets = dailyBuckets(10);
  const hrv = series({
    id: "hrv",
    metric: "health.hrv",
    label: "HRV",
    unit: "ms",
    missingPolicy: "gap",
    aggregation: "avg",
    additive: false,
    breakdownKey: null,
    breakdownLabel: null,
    values: [50, 52, 49, 51, 53, 48, 50, 52, 450, 51],
    total: 90,
    count: 10,
  });
  const payload: PlotQueryOutput = {
    dateFrom: "2030-01-01",
    dateTo: "2030-01-10",
    granularity: "day",
    compare: "none",
    compareRange: null,
    buckets,
    series: [hrv],
    warnings: [],
  };

  render(
    <PlotCanvas
      title="HRV Focus"
      layout="overlay"
      data={payload}
      defaultScaleMode="focus"
    />,
  );

  expect(await screen.findByText(/Focused Y range/)).toBeVisible();
  expect(screen.getByText(/1 above/)).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Return to full range" }),
  );
  await waitFor(() =>
    expect(screen.queryByText(/Focused Y range/)).not.toBeInTheDocument(),
  );
});
