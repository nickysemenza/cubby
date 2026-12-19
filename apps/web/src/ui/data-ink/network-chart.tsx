import type { ComponentProps } from "react";

import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";

import type { NetworkFlowCanvas as NetworkFlowCanvasComponent } from "./network-flow-canvas";

export interface NetworkChartNode {
  id: string;
  label: string;
  color: string;
  size: number;
  selected?: boolean;
  onSelect?: () => void;
}

export interface NetworkChartLink {
  source: string;
  target: string;
  weight?: number;
  native?: boolean;
  /** Accessible edge description; defaults to human node labels, never entity IDs. */
  ariaLabel?: string;
}

const NetworkChartFallback = () => (
  <div className="h-[400px] w-full rounded-lg border border-border bg-muted/25" />
);

const LazyNetworkFlowCanvas = browserOnlyLazy<
  ComponentProps<typeof NetworkFlowCanvasComponent>
>(
  import.meta.env.SSR
    ? null
    : () =>
        import("./network-flow-canvas").then((module) => ({
          default: module.NetworkFlowCanvas,
        })),
  NetworkChartFallback,
);

export function NetworkChart(
  props: ComponentProps<typeof NetworkFlowCanvasComponent>,
) {
  return <LazyNetworkFlowCanvas {...props} />;
}
