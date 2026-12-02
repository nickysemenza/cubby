import type { ResponsiveBar as NivoResponsiveBar } from "@nivo/bar";
import type { ResponsiveLine as NivoResponsiveLine } from "@nivo/line";
import type { ResponsiveNetwork as NivoResponsiveNetwork } from "@nivo/network";
import type { ResponsivePie as NivoResponsivePie } from "@nivo/pie";
import type { ResponsiveSankey as NivoResponsiveSankey } from "@nivo/sankey";
import type { ResponsiveSunburst as NivoResponsiveSunburst } from "@nivo/sunburst";
import type { ResponsiveTree as NivoResponsiveTree } from "@nivo/tree";
import type { ResponsiveTreeMap as NivoResponsiveTreeMap } from "@nivo/treemap";
import type { ComponentProps, ComponentType } from "react";

import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";

// nivo's responsive charts measure their container before drawing anything,
// so on the server they render only an empty full-size box. Rendering that box
// here keeps the server HTML the same while ~800 KB of charting code (nivo,
// d3, react-spring) stays out of the Worker.
function ChartBox() {
  return <div style={{ width: "100%", height: "100%" }} />;
}

/**
 * Wrap one nivo responsive chart. The loader must keep its
 * `import.meta.env.SSR ? null : …` guard at the call site so the Worker build
 * drops the import.
 */
function browserOnlyChart<Chart>(
  load: (() => Promise<{ default: ComponentType<object> }>) | null,
): Chart {
  const Lazy = browserOnlyLazy(load, ChartBox);
  // nivo re-measures after a resize, so one frame can still draw at the old
  // width; clipping sideways keeps that frame from widening the page.
  function ClippedChart(props: ComponentProps<typeof Lazy>) {
    return (
      <div style={{ width: "100%", height: "100%", overflowX: "clip" }}>
        <Lazy {...props} />
      </div>
    );
  }
  // SAFETY: the wrapper forwards props unchanged to the chart `load` resolves,
  // whose real (generic) signature is `Chart`; `browserOnlyLazy` only erases it.
  return ClippedChart as Chart;
}

export const ResponsiveBar = browserOnlyChart<typeof NivoResponsiveBar>(
  import.meta.env.SSR
    ? null
    : () =>
        import("@nivo/bar").then((m) => ({
          // SAFETY: props reach it unchanged from the typed export below.
          default: m.ResponsiveBar as ComponentType<object>,
        })),
);

export const ResponsiveLine = browserOnlyChart<typeof NivoResponsiveLine>(
  import.meta.env.SSR
    ? null
    : () =>
        import("@nivo/line").then((m) => ({
          // SAFETY: props reach it unchanged from the typed export below.
          default: m.ResponsiveLine as ComponentType<object>,
        })),
);

export const ResponsivePie = browserOnlyChart<typeof NivoResponsivePie>(
  import.meta.env.SSR
    ? null
    : () =>
        import("@nivo/pie").then((m) => ({
          // SAFETY: props reach it unchanged from the typed export below.
          default: m.ResponsivePie as ComponentType<object>,
        })),
);

export const ResponsiveSankey = browserOnlyChart<typeof NivoResponsiveSankey>(
  import.meta.env.SSR
    ? null
    : () =>
        import("@nivo/sankey").then((m) => ({
          // SAFETY: props reach it unchanged from the typed export below.
          default: m.ResponsiveSankey as ComponentType<object>,
        })),
);

export const ResponsiveNetwork = browserOnlyChart<typeof NivoResponsiveNetwork>(
  import.meta.env.SSR
    ? null
    : () =>
        import("@nivo/network").then((m) => ({
          // SAFETY: the typed export forwards props unchanged to this renderer.
          default: m.ResponsiveNetwork as ComponentType<object>,
        })),
);

export const ResponsiveTreeMap = browserOnlyChart<typeof NivoResponsiveTreeMap>(
  import.meta.env.SSR
    ? null
    : () =>
        import("@nivo/treemap").then((m) => ({
          // SAFETY: the typed export forwards props unchanged to this renderer.
          default: m.ResponsiveTreeMap as ComponentType<object>,
        })),
);

export const ResponsiveSunburst = browserOnlyChart<
  typeof NivoResponsiveSunburst
>(
  import.meta.env.SSR
    ? null
    : () =>
        import("@nivo/sunburst").then((m) => ({
          // SAFETY: the typed export forwards props unchanged to this renderer.
          default: m.ResponsiveSunburst as ComponentType<object>,
        })),
);

export const ResponsiveTree = browserOnlyChart<typeof NivoResponsiveTree>(
  import.meta.env.SSR
    ? null
    : () =>
        import("@nivo/tree").then((m) => ({
          // SAFETY: the typed export forwards props unchanged to this renderer.
          default: m.ResponsiveTree as ComponentType<object>,
        })),
);
