import type { PlotQueryOutput, PlotSeriesOut } from "@cubby/schemas/plot";
import { z } from "zod";

import type { EffectivePlotLayout } from "./plot-layout";
import {
  isGapBridgeEligible,
  isModeledTrendMetric,
  plotGapModeSchema,
  plotScaleModeSchema,
  type PlotGapMode,
  type PlotScaleMode,
} from "./plot-scale";
import {
  plotTrendlineModeSchema,
  type PlotTrendlineMode,
} from "./plot-trendline";

/** Per-series display overrides; omitted fields inherit the panel setting. */
const seriesDisplayEntrySchema = z.object({
  trendline: plotTrendlineModeSchema.optional(),
  gapMode: plotGapModeSchema.optional(),
  scaleMode: plotScaleModeSchema.optional(),
  showCompare: z.boolean().optional(),
});

export type SeriesDisplayEntry = z.infer<typeof seriesDisplayEntrySchema>;

/** Per-series display overrides keyed by `requestId`. */
export const seriesDisplaySchema = z.record(
  z.string().min(1),
  seriesDisplayEntrySchema,
);

export type SeriesDisplay = z.infer<typeof seriesDisplaySchema>;

export interface PanelDisplayDefaults {
  trendline: PlotTrendlineMode;
  gapMode: PlotGapMode;
  scaleMode: PlotScaleMode;
  compareMode: PlotQueryOutput["compare"];
}

export interface ResolvedSeriesDisplay {
  entry: SeriesDisplayEntry | undefined;
  /** Requested smoothing/fit mode after inheriting panel default. */
  requestedTrendline: PlotTrendlineMode;
  /** Effective smoothing/fit mode after double-smoothing safeguards. */
  trendline: PlotTrendlineMode;
  /** Effective gap display mode. */
  gapMode: PlotGapMode;
  /** Requested scale mode after inheriting panel default. */
  requestedScaleMode: PlotScaleMode;
  /** Effective scale mode applied to this series' Y-axis. */
  effectiveScaleMode: PlotScaleMode;
  /** Whether the series has an explicit compare visibility override (`true`/`false`) or inherits (`undefined`). */
  requestedShowCompare: boolean | undefined;
  /** Whether the comparison baseline line/delta should be drawn for this series. */
  showCompare: boolean;
  /** Whether this series actually has finite comparison baseline data in the response. */
  hasCompareBaseline: boolean;
  /** Explicit reason when per-series scale override cannot apply (e.g. shared overlay axis). */
  scaleIncompatibleReason: string | null;
  /** Explicit reason when comparison baseline is unavailable. */
  compareUnavailableReason: string | null;
  /** Explicit reason when gap bridging cannot apply to this series. */
  gapIncompatibleReason: string | null;
  /** Explicit reason when trendline override is skipped or incompatible. */
  trendlineIncompatibleReason: string | null;
  /** All human-readable incompatibility/unavailability notices for this series. */
  notices: string[];
}

export function getSeriesDisplayEntry(
  display: SeriesDisplay | undefined,
  requestId: string,
): SeriesDisplayEntry | undefined {
  return display?.[requestId];
}

export function hasSeriesDisplayOverrides(
  entry: SeriesDisplayEntry | undefined,
): boolean {
  if (!entry) return false;
  return (
    entry.trendline !== undefined ||
    entry.gapMode !== undefined ||
    entry.scaleMode !== undefined ||
    entry.showCompare !== undefined
  );
}

export function countSeriesDisplayOverrides(
  entry: SeriesDisplayEntry | undefined,
): number {
  if (!entry) return 0;
  let count = 0;
  if (entry.trendline !== undefined) count += 1;
  if (entry.gapMode !== undefined) count += 1;
  if (entry.scaleMode !== undefined) count += 1;
  if (entry.showCompare !== undefined) count += 1;
  return count;
}

/**
 * Merge a partial override patch for `requestId` into `display`.
 * Fields set to `undefined` revert to inheriting the panel setting, and empty
 * entries are pruned so URL state stays compact.
 */
export function updateSeriesDisplayEntry(
  display: SeriesDisplay | undefined,
  requestId: string,
  patch: Partial<SeriesDisplayEntry>,
): SeriesDisplay {
  const next: SeriesDisplay = display ? { ...display } : {};
  const merged: SeriesDisplayEntry = { ...next[requestId], ...patch };
  const cleaned: SeriesDisplayEntry = {};
  if (merged.trendline !== undefined) cleaned.trendline = merged.trendline;
  if (merged.gapMode !== undefined) cleaned.gapMode = merged.gapMode;
  if (merged.scaleMode !== undefined) cleaned.scaleMode = merged.scaleMode;
  if (merged.showCompare !== undefined)
    cleaned.showCompare = merged.showCompare;

  if (hasSeriesDisplayOverrides(cleaned)) {
    next[requestId] = cleaned;
  } else {
    delete next[requestId];
  }
  return next;
}

/** Remove all overrides for `requestId` so it inherits panel settings. */
export function resetSeriesDisplayEntry(
  display: SeriesDisplay | undefined,
  requestId: string,
): SeriesDisplay {
  if (!display || !(requestId in display)) {
    return display ? { ...display } : {};
  }
  const next: SeriesDisplay = { ...display };
  delete next[requestId];
  return next;
}

function seriesHasCompareBaseline(
  series: Pick<PlotSeriesOut, "compareValues">,
): boolean {
  return Boolean(
    series.compareValues?.some(
      (v) => v !== null && v !== undefined && Number.isFinite(v),
    ),
  );
}

/**
 * Resolve effective per-series display settings by inheriting panel defaults
 * and reporting explicit incompatibilities for overlays or unavailable
 * comparison baselines.
 */
export function resolveSeriesDisplay(opts: {
  series: Pick<
    PlotSeriesOut,
    | "requestId"
    | "metric"
    | "missingPolicy"
    | "aggregation"
    | "additive"
    | "compareValues"
  >;
  display: SeriesDisplay | undefined;
  panel: PanelDisplayDefaults;
  layout: EffectivePlotLayout;
  useBar: boolean;
  /** True when multiple series share one Y-axis in an overlay. */
  sharedOverlayAxis: boolean;
}): ResolvedSeriesDisplay {
  const { series, display, panel, layout, useBar, sharedOverlayAxis } = opts;
  const entry = getSeriesDisplayEntry(display, series.requestId);
  const notices: string[] = [];

  // 1. Smoothing / fit (trendline)
  const requestedTrendline = entry?.trendline ?? panel.trendline;
  let trendline: PlotTrendlineMode = requestedTrendline;
  let trendlineIncompatibleReason: string | null = null;

  if (layout !== "lanes" && layout !== "overlay") {
    if (entry?.trendline !== undefined && entry.trendline !== "none") {
      trendline = "none";
      trendlineIncompatibleReason =
        "Smoothing and fit overrides apply in synced lanes or overlay";
      notices.push(trendlineIncompatibleReason);
    }
  } else if (
    requestedTrendline === "rolling" &&
    isModeledTrendMetric(series.metric)
  ) {
    trendline = "none";
    if (entry?.trendline === "rolling") {
      trendlineIncompatibleReason =
        "Rolling average skipped: series is already a modeled trend";
      notices.push(trendlineIncompatibleReason);
    }
  }

  // 2. Gap mode
  const requestedGapMode = entry?.gapMode ?? panel.gapMode;
  let gapMode: PlotGapMode = requestedGapMode;
  let gapIncompatibleReason: string | null = null;

  if (entry?.gapMode === "bridge_all" || entry?.gapMode === "bridge_single") {
    if (layout !== "lanes" && layout !== "overlay") {
      gapMode = "open";
      gapIncompatibleReason = "Gap bridging applies in synced lanes or overlay";
      notices.push(gapIncompatibleReason);
    } else if (!isGapBridgeEligible(series, useBar)) {
      gapMode = "open";
      gapIncompatibleReason = useBar
        ? "Gap bridging is unavailable on bar series"
        : "Gap bridging only applies to continuous series with missing gaps";
      notices.push(gapIncompatibleReason);
    }
  }

  // 3. Y-axis scale mode
  const requestedScaleMode = entry?.scaleMode ?? panel.scaleMode;
  let effectiveScaleMode: PlotScaleMode = requestedScaleMode;
  let scaleIncompatibleReason: string | null = null;

  if (entry?.scaleMode !== undefined) {
    if (layout === "overlay" && sharedOverlayAxis) {
      effectiveScaleMode = panel.scaleMode;
      scaleIncompatibleReason =
        "Per-series scale applies in synced lanes; overlay shares one Y-axis";
      notices.push(scaleIncompatibleReason);
    } else if (layout !== "lanes" && layout !== "overlay") {
      effectiveScaleMode = panel.scaleMode;
      scaleIncompatibleReason = "Per-series scale applies in synced lanes only";
      notices.push(scaleIncompatibleReason);
    }
  }

  // 4. Comparison baseline visibility
  const hasCompareBaseline = seriesHasCompareBaseline(series);
  const requestedShowCompare = entry?.showCompare;
  let showCompare: boolean;
  let compareUnavailableReason: string | null = null;

  if (requestedShowCompare === false) {
    showCompare = false;
  } else if (requestedShowCompare === true) {
    if (panel.compareMode === "none") {
      showCompare = false;
      compareUnavailableReason =
        "Comparison baseline unavailable: enable Compare on the panel";
      notices.push(compareUnavailableReason);
    } else if (!hasCompareBaseline) {
      showCompare = false;
      compareUnavailableReason =
        "Comparison baseline unavailable for this series in this window";
      notices.push(compareUnavailableReason);
    } else {
      showCompare = true;
    }
  } else {
    showCompare = panel.compareMode !== "none" && hasCompareBaseline;
  }

  return {
    entry,
    requestedTrendline,
    trendline,
    gapMode,
    requestedScaleMode,
    effectiveScaleMode,
    requestedShowCompare,
    showCompare,
    hasCompareBaseline,
    scaleIncompatibleReason,
    compareUnavailableReason,
    gapIncompatibleReason,
    trendlineIncompatibleReason,
    notices,
  };
}
