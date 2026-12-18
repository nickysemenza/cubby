import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vite-plus/test";
import { userEvent, page } from "vite-plus/test/browser";

import { PlotCanvas } from "./plot-canvas";
import { data, series } from "./plot-readout.fixtures";

it("keeps the Spending inspector on the locked bucket and drops the split on mobile", async () => {
  await page.viewport(1100, 800);
  render(
    <PlotCanvas
      title="Spending"
      layout="breakdown"
      data={data([series({})])}
      sideBreakdown
    />,
  );
  const slider = await screen.findByRole("slider", { name: "Spending period" });
  const plot = await screen.findByRole("img", { name: "Spending" });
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
  await page.viewport(390, 850);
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
