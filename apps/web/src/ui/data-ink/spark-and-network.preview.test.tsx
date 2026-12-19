import { render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { NetworkFlowCanvas } from "./network-flow-canvas";
import { SeriesCursorProvider } from "./series-cursor";
import {
  EChartBulletBar,
  EChartRangePill,
  EChartSparkBars,
  EChartSparkLine,
} from "./spark-echarts";

it("preserves caller sparkline labels on real ECharts after render and updates without duplicate descriptions", async () => {
  const periods = ["2026-01", "2026-02", "2026-03"];

  const renderSparks = (suffix: string, values: readonly (number | null)[]) => (
    <SeriesCursorProvider periods={periods}>
      <EChartSparkLine
        values={values}
        periods={periods}
        label={`Synthetic line ${suffix}`}
      />
      <EChartSparkBars
        values={values}
        periods={periods}
        label={`Synthetic bars ${suffix}`}
      />
      <EChartSparkLine
        values={values}
        label={`Synthetic decorative ${suffix}`}
      />
      <EChartBulletBar
        actual={values[2] ?? 5}
        committed={2}
        target={10}
        label={`Synthetic bullet ${suffix}`}
      />
      <EChartRangePill
        min={0}
        max={10}
        low={2}
        high={8}
        p50={5}
        value={values[2] ?? 5}
        label={`Synthetic range ${suffix}`}
      />
    </SeriesCursorProvider>
  );

  const view = render(renderSparks("v1", [2, 4, 6]));

  // Wait for all 5 real ECharts SVG instances to mount and render.
  await waitFor(
    () => {
      expect(view.container.querySelectorAll("svg").length).toBe(5);
    },
    { timeout: 5000 },
  );

  const checkHostLabels = (expectedSuffix: string) => {
    const hosts = Array.from(
      view.container.querySelectorAll<HTMLElement>('[role="img"][aria-label]'),
    );
    expect(hosts.map((el) => el.getAttribute("aria-label"))).toEqual([
      `Synthetic line ${expectedSuffix}`,
      `Synthetic bars ${expectedSuffix}`,
      `Synthetic decorative ${expectedSuffix}`,
      `Synthetic bullet ${expectedSuffix}`,
      `Synthetic range ${expectedSuffix}`,
    ]);
    for (const el of view.container.querySelectorAll("[aria-label]")) {
      expect(el.getAttribute("aria-label")).not.toMatch(/This is a chart/i);
    }
    // Inner ECharts hosts sit inside aria-hidden wrappers, so screen readers
    // never receive duplicate img announcements alongside the scrub buttons or
    // sr-only MicroFigure text.
    expect(screen.queryAllByRole("img")).toHaveLength(0);
    expect(screen.getAllByRole("button")).toHaveLength(2);
    expect(screen.getByText(`Synthetic bullet ${expectedSuffix}`)).toBeTruthy();
    expect(screen.getByText(`Synthetic range ${expectedSuffix}`)).toBeTruthy();
  };

  checkHostLabels("v1");

  // Re-render with updated values and labels to verify ECharts setOption
  // updates never clobber the caller labels.
  view.rerender(renderSparks("v2", [3, 7, 9]));

  await waitFor(() => {
    checkHostLabels("v2");
  });
});

it("exposes human node names on ReactFlow edges and never raw entity IDs", async () => {
  const view = render(
    <div style={{ width: 640, height: 420 }}>
      <NetworkFlowCanvas
        summary="Synthetic network with three nodes and three links"
        height={400}
        data={{
          nodes: [
            {
              id: "SYN-ALPHA",
              label: "Alpha Node",
              color: "#2563eb",
              size: 28,
            },
            { id: "SYN-BETA", label: "Beta Node", color: "#16a34a", size: 24 },
            { id: "SYN-BLANK", label: "   ", color: "#9333ea", size: 20 },
          ],
          links: [
            { source: "SYN-ALPHA", target: "SYN-BETA", weight: 4 },
            {
              source: "SYN-BETA",
              target: "SYN-ALPHA",
              weight: 2,
              ariaLabel: "Beta Node linked with Alpha Node",
            },
            { source: "SYN-ALPHA", target: "SYN-BLANK", weight: 1 },
          ],
        }}
      />
    </div>,
  );

  await waitFor(
    () => {
      expect(view.container.querySelectorAll(".react-flow__edge").length).toBe(
        3,
      );
    },
    { timeout: 5000 },
  );

  const edgeLabels = Array.from(
    view.container.querySelectorAll<Element>(".react-flow__edge"),
  ).map((el) => el.getAttribute("aria-label"));

  expect(edgeLabels).toEqual([
    "Alpha Node to Beta Node",
    "Beta Node linked with Alpha Node",
    "Connection from Alpha Node",
  ]);

  for (const label of edgeLabels) {
    expect(label).not.toContain("SYN-ALPHA");
    expect(label).not.toContain("SYN-BETA");
    expect(label).not.toContain("SYN-BLANK");
    expect(label).not.toMatch(/^Edge from /);
  }
});
