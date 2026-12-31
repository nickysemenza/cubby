import type { Entity } from "@cubby/schemas/entity";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { createContext, type ReactNode, useContext } from "react";

export type HoverPreviewRendererProps = {
  entity: BrowserRoutedEntity;
  id: string;
  seedName?: string;
};

type WorkbenchInspectorRendererProps = {
  entity: Entity;
  id: string;
  onClose?: () => void;
  overviewSupplement?: ReactNode;
  seedName?: string;
};

export interface RecordOverlaySlots {
  renderHoverPreview: (props: HoverPreviewRendererProps) => ReactNode;
  renderWorkbenchInspector: (
    props: WorkbenchInspectorRendererProps,
  ) => ReactNode;
}

const RecordOverlaySlotsContext = createContext<RecordOverlaySlots | null>(
  null,
);

/** Supplies the lazy hover-preview and inspector-drill renderers from the app shell. */
export const RecordOverlaySlotsProvider = RecordOverlaySlotsContext.Provider;

export const useRecordOverlaySlots = () =>
  useContext(RecordOverlaySlotsContext);
