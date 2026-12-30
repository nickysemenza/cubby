import type { EChartsCoreOption } from "echarts/core";

import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";

import { ChartSkeleton } from "./chart-skeleton";
import type { EChartClickEvent, EChartProps } from "./echarts-client";

export type { EChartClickEvent, EChartProps, EChartsCoreOption };

function MicroBox() {
  return <span style={{ display: "block", width: "100%", height: "100%" }} />;
}

/**
 * SSR-safe Apache ECharts renderer. The `import.meta.env.SSR ? null` guard
 * sits at the call site so the Cloudflare Worker build drops ECharts
 * completely and keeps server isolate startup lean. Full-size charts hold an
 * axis skeleton until hydrated; SVG micro-charts hold an empty box.
 */
const loadEChartClient = import.meta.env.SSR
  ? null
  : () => import("./echarts-client");

const LazyEChart = browserOnlyLazy<EChartProps>(
  loadEChartClient,
  ChartSkeleton,
);

const LazyMicroEChart = browserOnlyLazy<EChartProps>(
  loadEChartClient,
  MicroBox,
);

export function EChart(props: EChartProps) {
  const Chart = props.renderer === "svg" ? LazyMicroEChart : LazyEChart;
  return (
    <span
      style={{
        display: "block",
        width: "100%",
        height: "100%",
        overflowX: "clip",
      }}
    >
      <Chart {...props} />
    </span>
  );
}
