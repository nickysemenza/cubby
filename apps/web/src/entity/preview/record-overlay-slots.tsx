import type { Entity } from "@cubby/schemas/entity";
import { createContext, type ReactNode, useContext } from "react";

import type { HoverPreviewEntity } from "./preview-entities";

export type HoverPreviewRendererProps = {
  entity: HoverPreviewEntity;
  id: string;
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
export function RecordOverlaySlotsProvider({
  slots,
  children,
}: {
  slots: RecordOverlaySlots;
  children: ReactNode;
}) {
  return (
    <RecordOverlaySlotsContext.Provider value={slots}>
      {children}
    </RecordOverlaySlotsContext.Provider>
  );
}

export const useRecordOverlaySlots = () =>
  useContext(RecordOverlaySlotsContext);
