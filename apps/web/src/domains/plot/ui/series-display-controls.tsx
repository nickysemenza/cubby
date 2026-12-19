import type { PlotLayoutMode } from "@cubby/schemas/plot";
import { cn } from "cn";
import { useId, useState } from "react";

import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { EffectivePlotLayout } from "./plot-layout";
import type { PlotGapMode, PlotScaleMode } from "./plot-scale";
import type { PlotTrendlineMode } from "./plot-trendline";
import {
  countSeriesDisplayOverrides,
  getSeriesDisplayEntry,
  hasSeriesDisplayOverrides,
  resetSeriesDisplayEntry,
  updateSeriesDisplayEntry,
  type PanelDisplayDefaults,
  type SeriesDisplay,
  type SeriesDisplayEntry,
} from "./series-display";

export interface SeriesDisplayControlsProps {
  requestId: string;
  display?: SeriesDisplay;
  onChange: (next: SeriesDisplay) => void;
  /** Optional series label for accessible trigger and group labels. */
  seriesLabel?: string;
  /** Optional active layout so overlay scale incompatibility is indicated inline. */
  layout?: EffectivePlotLayout | PlotLayoutMode;
  /** True when multiple series share one Y-axis in an overlay. */
  sharedOverlayAxis?: boolean;
  /** False when the panel comparison is off or this series has no comparison baseline. */
  compareAvailable?: boolean;
  /** Optional panel defaults shown as context on "Inherit" controls. */
  panelDefaults?: Partial<PanelDisplayDefaults>;
  /** Optional compatibility hints for this series. */
  isBarSeries?: boolean;
  isModeledTrend?: boolean;
  gapBridgeEligible?: boolean;
}

const TRENDLINE_OPTIONS: ReadonlyArray<{
  value: PlotTrendlineMode | undefined;
  label: string;
}> = [
  { value: undefined, label: "Inherit" },
  { value: "none", label: "Off" },
  { value: "rolling", label: "Rolling" },
  { value: "linear", label: "Linear" },
];

const SCALE_OPTIONS: ReadonlyArray<{
  value: PlotScaleMode | undefined;
  label: string;
}> = [
  { value: undefined, label: "Inherit" },
  { value: "auto", label: "Auto" },
  { value: "linear", label: "Linear" },
  { value: "zero", label: "Zero" },
  { value: "log", label: "Log" },
  { value: "focus", label: "Focus" },
];

const GAP_OPTIONS: ReadonlyArray<{
  value: PlotGapMode | undefined;
  label: string;
}> = [
  { value: undefined, label: "Inherit" },
  { value: "bridge_all", label: "Bridge gaps" },
  { value: "bridge_single", label: "Bridge 1-gap" },
  { value: "open", label: "Open" },
];

const COMPARE_OPTIONS: ReadonlyArray<{
  value: boolean | undefined;
  label: string;
}> = [
  { value: undefined, label: "Inherit" },
  { value: true, label: "Show" },
  { value: false, label: "Hide" },
];

function summarizeOverrides(entry: SeriesDisplayEntry | undefined): string[] {
  if (!entry) return [];
  const tags: string[] = [];
  if (entry.trendline !== undefined) {
    tags.push(
      entry.trendline === "none"
        ? "Fit off"
        : entry.trendline === "rolling"
          ? "Rolling"
          : "Linear",
    );
  }
  if (entry.scaleMode !== undefined) {
    const labels: Record<PlotScaleMode, string> = {
      auto: "Auto",
      linear: "Linear scale",
      zero: "Zero scale",
      log: "Log",
      focus: "Focus",
    };
    tags.push(labels[entry.scaleMode]);
  }
  if (entry.gapMode !== undefined) {
    tags.push(
      entry.gapMode === "bridge_all"
        ? "Bridge gaps"
        : entry.gapMode === "bridge_single"
          ? "Bridge 1-gap"
          : "Open gaps",
    );
  }
  if (entry.showCompare !== undefined) {
    tags.push(entry.showCompare ? "Compare on" : "Compare off");
  }
  return tags;
}

function OptionGroup<T>({
  label,
  value,
  options,
  onSelect,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onSelect: (next: T) => void;
}) {
  return (
    <fieldset className="space-y-1">
      <legend className="text-2xs font-medium text-muted-foreground">
        {label}
      </legend>
      <div className="flex flex-wrap items-center gap-1">
        {options.map((opt) => {
          const active = opt.value === value;
          return (
            <button
              key={opt.label}
              type="button"
              aria-pressed={active}
              onClick={() => onSelect(opt.value)}
              className={cn(
                "inline-flex h-5 items-center rounded-chip border px-1.5 text-2xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                active
                  ? "border-border bg-sheet text-foreground-strong shadow-2xs"
                  : "border-transparent bg-transparent text-muted-foreground hover:bg-well hover:text-foreground",
              )}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

/**
 * Compact per-series display overrides rendered under a series in the Explore
 * watchlist. Defaults to inheriting panel settings; explicitly flags overlay
 * incompatibilities and unavailable comparison baselines.
 */
export function SeriesDisplayControls({
  requestId,
  display,
  onChange,
  seriesLabel,
  layout,
  sharedOverlayAxis,
  compareAvailable,
  panelDefaults,
  isBarSeries,
  isModeledTrend,
  gapBridgeEligible,
}: SeriesDisplayControlsProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const entry = getSeriesDisplayEntry(display, requestId);
  const overrideCount = countSeriesDisplayOverrides(entry);
  const hasOverrides = hasSeriesDisplayOverrides(entry);
  const summaryTags = summarizeOverrides(entry);

  const isOverlayShared =
    sharedOverlayAxis === true ||
    (layout === "overlay" && sharedOverlayAxis !== false);
  const isNonLaneLayout =
    layout === "normalized" ||
    layout === "breakdown" ||
    layout === "donut" ||
    layout === "scatter";

  const scaleNote = isOverlayShared
    ? "Per-series scale applies in synced lanes; overlay shares one Y-axis."
    : isNonLaneLayout
      ? "Per-series scale applies in synced lanes only."
      : null;

  const compareUnavailable =
    compareAvailable === false || panelDefaults?.compareMode === "none";
  const compareNote = compareUnavailable
    ? panelDefaults?.compareMode === "none"
      ? "Comparison baseline unavailable: enable Compare on the panel."
      : "Comparison baseline unavailable for this series in this window."
    : null;

  const trendlineNote =
    isModeledTrend && entry?.trendline === "rolling"
      ? "Rolling average skipped: series is already a modeled trend."
      : isNonLaneLayout &&
          entry?.trendline !== undefined &&
          entry.trendline !== "none"
        ? "Smoothing and fit apply in synced lanes or overlay."
        : null;

  const gapNote =
    (entry?.gapMode === "bridge_all" || entry?.gapMode === "bridge_single") &&
    (isBarSeries || gapBridgeEligible === false)
      ? isBarSeries
        ? "Gap bridging is unavailable on bar series."
        : "Gap bridging only applies to continuous series with missing gaps."
      : null;

  const update = (patch: Partial<SeriesDisplayEntry>) => {
    onChange(updateSeriesDisplayEntry(display, requestId, patch));
  };

  return (
    <div className="mt-1.5">
      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={
            seriesLabel
              ? `Display settings for ${seriesLabel}`
              : "Series display settings"
          }
          onClick={() => setOpen((prev) => !prev)}
          className={cn(
            "inline-flex h-5 items-center gap-1 rounded-chip px-1.5 text-2xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            hasOverrides
              ? "border border-hairline bg-sheet text-foreground-strong hover:bg-well"
              : "text-muted-foreground hover:bg-well hover:text-foreground",
          )}
        >
          <span>Display</span>
          {overrideCount > 0 ? (
            <span className="font-mono text-2xs text-muted-foreground tabular-nums">
              · {overrideCount}
            </span>
          ) : null}
          <ChevronDownIcon
            aria-hidden="true"
            className={cn(
              "size-2.5 transition-transform",
              open && "rotate-180",
            )}
          />
        </button>

        {!open && summaryTags.length > 0 ? (
          <span className="truncate text-2xs text-muted-foreground">
            {summaryTags.join(" · ")}
          </span>
        ) : null}
      </div>

      {open ? (
        <div
          id={panelId}
          className="mt-1.5 rounded-control border border-hairline bg-sheet/80 p-2"
        >
          <Stack gap="xs">
            <OptionGroup
              label="Smoothing & fit"
              value={entry?.trendline}
              options={TRENDLINE_OPTIONS}
              onSelect={(trendline) => update({ trendline })}
            />
            {trendlineNote ? (
              <output className="block text-2xs text-muted-foreground">
                {trendlineNote}
              </output>
            ) : null}

            <OptionGroup
              label="Scale"
              value={entry?.scaleMode}
              options={SCALE_OPTIONS}
              onSelect={(scaleMode) => update({ scaleMode })}
            />
            {scaleNote ? (
              <output className="block text-2xs text-muted-foreground">
                {scaleNote}
              </output>
            ) : null}

            <OptionGroup
              label="Gaps"
              value={entry?.gapMode}
              options={GAP_OPTIONS}
              onSelect={(gapMode) => update({ gapMode })}
            />
            {gapNote ? (
              <output className="block text-2xs text-muted-foreground">
                {gapNote}
              </output>
            ) : null}

            <OptionGroup
              label="Comparison"
              value={entry?.showCompare}
              options={COMPARE_OPTIONS}
              onSelect={(showCompare) => update({ showCompare })}
            />
            {compareNote ? (
              <output className="block text-2xs text-muted-foreground">
                {compareNote}
              </output>
            ) : null}

            {hasOverrides ? (
              <Row justify="end" className="border-t border-hairline pt-1.5">
                <button
                  type="button"
                  onClick={() =>
                    onChange(resetSeriesDisplayEntry(display, requestId))
                  }
                  className="inline-flex h-5 items-center rounded-chip px-1.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-well hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  Reset to panel
                </button>
              </Row>
            ) : null}
          </Stack>
        </div>
      ) : null}
    </div>
  );
}
