import { lazy, type ReactNode } from "react";

import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";

import {
  type HoverPreviewRendererProps,
  type RecordOverlaySlots,
  RecordOverlaySlotsProvider,
} from "./record-overlay-slots";

const LazyHoverPreviewContent = browserOnlyLazy<HoverPreviewRendererProps>(
  import.meta.env.SSR
    ? null
    : () =>
        import("~/entity/components/entity-preview-content").then((module) => ({
          default: module.EntityPreviewContent,
        })),
);

const LazyWorkbenchInspector = lazy(() =>
  import("~/entity/entity-detail/entity-workbench-inspector").then(
    (module) => ({
      default: module.EntityWorkbenchInspector,
    }),
  ),
);

const defaultSlots: RecordOverlaySlots = {
  renderHoverPreview: (props) => <LazyHoverPreviewContent {...props} />,
  renderWorkbenchInspector: (props) => <LazyWorkbenchInspector {...props} />,
};

/**
 * Installs the lazy hover-preview and floating-inspector-drill renderers at
 * the shell root so lower-level link primitives never import them directly.
 */
export function RecordOverlayProvider({ children }: { children: ReactNode }) {
  return (
    <RecordOverlaySlotsProvider slots={defaultSlots}>
      {children}
    </RecordOverlaySlotsProvider>
  );
}
