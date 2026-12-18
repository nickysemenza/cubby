import type {
  PlotGranularity,
  PlotMetricDescriptor,
  PlotQueryOutput,
  PlotSeriesRequest,
} from "@cubby/schemas/plot";
import type { ReactNode } from "react";

import type {
  ExploreDeskState,
  ExploreHighlight,
  ExplorePanelState,
  ExploreReportFilter,
} from "./explore-state";
import type { PlotInspectTarget } from "./plot-canvas";

export interface ExploreFormulaSlotContext {
  activePanel: ExplorePanelState;
  metrics: readonly PlotMetricDescriptor[];
  dateFrom: string;
  dateTo: string;
  granularity: PlotGranularity;
  addSeries: (request: PlotSeriesRequest) => void;
  updateSeries: (series: PlotSeriesRequest[]) => void;
}

export interface ExploreEventBandsSlotContext {
  dateFrom: string;
  dateTo: string;
  granularity: PlotGranularity;
  enabledSources: readonly string[];
  onToggleSource: (sourceId: string) => void;
  onSetSources: (sourceIds: readonly string[]) => void;
}

export interface ExplorePivotSlotContext {
  activePanel: ExplorePanelState;
  data: PlotQueryOutput | undefined;
  isLoading: boolean;
  dateFrom: string;
  dateTo: string;
  granularity: PlotGranularity;
  filters: readonly ExploreReportFilter[];
  highlight: ExploreHighlight | null;
  onHighlight: (highlight: ExploreHighlight | null) => void;
  onInspect: (target: PlotInspectTarget, data: PlotQueryOutput) => void;
}

export interface ExploreSpecializedReportSlotContext {
  state: ExploreDeskState;
  dateFrom: string;
  dateTo: string;
  activePanel: ExplorePanelState;
  filters: readonly ExploreReportFilter[];
}

export interface ExplorePanelSlotContext {
  panel: ExplorePanelState;
  panelIndex: number;
  isActive: boolean;
  data: PlotQueryOutput | undefined;
  dateFrom: string;
  dateTo: string;
  granularity: PlotGranularity;
}

/**
 * Extension slots mounted by ROOT during integration for Formula Builder,
 * Event Bands, Pivot Table, and Specialized Reports.
 *
 * Explore renders cleanly when any or all slots are omitted.
 */
export interface ExploreWorkbenchSlots {
  /** Mounted inside the top desk rail / expandable drawer beside Add measure. */
  formulaBuilder?: (ctx: ExploreFormulaSlotContext) => ReactNode;
  /** Mounted as an aligned timeline strip above the linked chart panels. */
  eventBands?: (ctx: ExploreEventBandsSlotContext) => ReactNode;
  /** Optional compact toggle button mounted in the top toolbar for event bands. */
  eventBandsToggle?: (ctx: ExploreEventBandsSlotContext) => ReactNode;
  /** Mounted in the synchronized inspector when view === "pivot". */
  pivotTable?: (ctx: ExplorePivotSlotContext) => ReactNode;
  /** Mounted above the desk when a specialized report opens in Explore. */
  specializedReportBanner?: (
    ctx: ExploreSpecializedReportSlotContext,
  ) => ReactNode;
  /** Mounted inside each panel's header controls beside Swap / Unfiltered. */
  panelHeaderExtra?: (ctx: ExplorePanelSlotContext) => ReactNode;
}
