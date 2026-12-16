import type { EChartsCoreOption } from "echarts/core";
import type { ComponentProps } from "react";

import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";

import type EChartClient from "./echarts-client";
import type { EChartClickEvent, EChartProps } from "./echarts-client";

export type { EChartClickEvent, EChartProps, EChartsCoreOption };

function ChartBox() {
  return <div style={{ width: "100%", height: "100%" }} />;
}

/**
 * SSR-safe Apache ECharts canvas renderer. The `import.meta.env.SSR ? null`
 * guard sits at the call site so the Cloudflare Worker build drops ECharts
 * completely and keeps server isolate startup lean.
 */
const LazyEChart = browserOnlyLazy<ComponentProps<typeof EChartClient>>(
  import.meta.env.SSR ? null : () => import("./echarts-client"),
  ChartBox,
);

export function EChart(props: EChartProps) {
  return (
    <div style={{ width: "100%", height: "100%", overflowX: "clip" }}>
      <LazyEChart {...props} />
    </div>
  );
}
