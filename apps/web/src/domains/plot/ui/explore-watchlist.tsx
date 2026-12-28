import type {
  PlotCatalogSpecTable,
  PlotGranularity,
  PlotGroupBy,
  PlotMetricDescriptor,
  PlotMetricId,
  PlotPreset,
  PlotQueryOutput,
  PlotSeriesRequest,
} from "@cubby/schemas/plot";
import { cn } from "cn";
import { useState } from "react";

import { resolvePlotSeriesStyle, useChartTokens } from "~/lib/chart-theme";
import { AddIcon } from "~/ui/icons/add.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { MoveUpIcon } from "~/ui/icons/move-up.gen";
import { SortIcon } from "~/ui/icons/sort.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { CatalogSpecControls } from "./catalog-spec-controls";
import {
  EXPLORE_GRANULARITY_LABELS,
  EXPLORE_GROUP_BY_LABELS,
  MAX_DIMENSIONS,
  formatMetricMeta,
  getSeriesDimensions,
  panelDisplayTitle,
  type ExplorePanelState,
  type ExploreStarterItem,
} from "./explore-state";
import { formatPlotDelta, formatPlotValue } from "./plot-format";
import { PLOT_METRIC_ICONS } from "./plot-icons";
import { isBarSeriesForPlot } from "./plot-options";
import { isModeledTrendMetric, isGapBridgeEligible } from "./plot-scale";
import type { SeriesDisplay } from "./series-display";
import { SeriesDisplayControls } from "./series-display-controls";

export interface ExploreWatchlistProps {
  panels: readonly ExplorePanelState[];
  activePanelId: string;
  activePanelData: PlotQueryOutput | undefined;
  sharedGranularity: PlotGranularity;
  unaffectedByPanelId: ReadonlyMap<string, number>;
  presets: readonly PlotPreset[];
  metricById: ReadonlyMap<PlotMetricId, PlotMetricDescriptor>;
  domainStarters: readonly ExploreStarterItem[];
  catalogSpecTables?: readonly PlotCatalogSpecTable[];
  onDisplayChange?: (display: SeriesDisplay) => void;
  onSelectPanel: (panelId: string) => void;
  onSwapPanelWithMain: (panelIndex: number) => void;
  onRemoveSeries: (seriesIndex: number) => void;
  onUpdateSeriesDimensions: (
    seriesIndex: number,
    nextDimensions: PlotGroupBy[],
  ) => void;
  onUpdateCatalogSpec?: (
    seriesIndex: number,
    request: PlotSeriesRequest,
  ) => void;
  onApplyStarter: (preset: PlotPreset) => void;
  onOpenAllStarters: () => void;
}

/**
 * Compact Market-desk left watchlist on Orchard Sheet surface.
 *
 * Shows the active panel's measures with units, aggregation, live totals, and
 * ordered breakdown dimensions (up to 3), plus linked-panel selection and
 * domain quick starters. Collapses cleanly into a compact disclosure on mobile.
 */
export function ExploreWatchlist({
  panels,
  activePanelId,
  activePanelData,
  sharedGranularity,
  unaffectedByPanelId,
  presets,
  metricById,
  domainStarters,
  catalogSpecTables,
  onDisplayChange,
  onSelectPanel,
  onSwapPanelWithMain,
  onRemoveSeries,
  onUpdateSeriesDimensions,
  onUpdateCatalogSpec,
  onApplyStarter,
  onOpenAllStarters,
}: ExploreWatchlistProps) {
  const tokens = useChartTokens();
  const [mobileOpen, setMobileOpen] = useState(false);

  const activePanel = panels.find((p) => p.id === activePanelId) ?? panels[0]!;

  // Resolve primary swatch & summary figure per metric from active query data.
  const summaryByRequest = new Map<
    string,
    { swatch: string; total: number | null; compareTotal: number | null }
  >();
  for (const s of activePanelData?.series ?? []) {
    if (s.role === "rollup") {
      if (s.path?.length) continue;
      summaryByRequest.set(s.requestId, {
        swatch: resolvePlotSeriesStyle(s, tokens).color,
        total: s.total,
        compareTotal: s.compareTotal,
      });
      continue;
    }
    if (!summaryByRequest.has(s.requestId)) {
      summaryByRequest.set(s.requestId, {
        swatch: resolvePlotSeriesStyle(s, tokens).color,
        total: s.total,
        compareTotal: s.compareTotal,
      });
    }
  }

  const content = (
    <div className="divide-y divide-border">
      {/* Watchlist measures */}
      <section aria-label="Watchlist measures" className="p-3">
        <Row justify="between" align="center" className="mb-2">
          <h2 className="text-xs font-semibold text-foreground-strong">
            Watchlist
          </h2>
          <span className="font-mono text-2xs text-muted-foreground tabular-nums">
            {activePanel.series.length} active
          </span>
        </Row>

        <Stack gap="xs">
          {activePanel.series.map((req, idx) => {
            const desc = metricById.get(req.metric);
            const MetricIcon = PLOT_METRIC_ICONS[req.metric];
            const requestId = req.seriesKey ?? "s" + idx;
            const summary = summaryByRequest.get(requestId);
            const source = activePanelData?.series.find(
              (s) => s.requestId === requestId,
            );
            const bar = isBarSeriesForPlot(req);
            const swatch =
              summary?.swatch ??
              tokens.palette[idx % tokens.palette.length] ??
              tokens.foreground;
            const dims = getSeriesDimensions(req);
            const supportedGroups =
              desc?.supportedGroupBys.filter(
                (dimension) => dimension !== "catalogSpec",
              ) ?? [];
            const availableGroups = supportedGroups.filter(
              (g) => !dims.includes(g),
            );
            const delta =
              desc && summary
                ? formatPlotDelta(
                    summary.total,
                    summary.compareTotal,
                    desc.unit,
                  )
                : null;

            return (
              <div
                key={req.seriesKey ?? `${req.metric}:${idx}`}
                className="rounded-control border border-hairline bg-canvas/50 p-2"
              >
                <div className="flex items-start justify-between gap-1.5">
                  <div className="flex min-w-0 items-start gap-1.5">
                    <span
                      className="mt-1 size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: swatch }}
                      aria-hidden="true"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1">
                        <MetricIcon
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span className="truncate text-xs font-medium text-foreground-strong">
                          {desc?.shortLabel ?? req.metric}
                        </span>
                      </div>
                      {desc ? (
                        <div className="text-2xs text-muted-foreground">
                          {formatMetricMeta(desc)}
                        </div>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {desc && summary && summary.total !== null ? (
                      <div className="text-right">
                        <div className="font-mono text-xs text-foreground-strong tabular-nums">
                          {formatPlotValue(summary.total, desc.unit, true)}
                        </div>
                        {delta?.pctText ? (
                          <div className="font-mono text-2xs text-muted-foreground tabular-nums">
                            {delta.pctText}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                    {activePanel.series.length > 1 ? (
                      <button
                        type="button"
                        onClick={() => onRemoveSeries(idx)}
                        aria-label={`Remove ${desc?.shortLabel ?? req.metric}`}
                        className="inline-flex size-5 items-center justify-center rounded-chip text-muted-foreground transition-colors hover:bg-well hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        <CloseIcon className="size-3" aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                </div>

                {onDisplayChange && (
                  <SeriesDisplayControls
                    requestId={requestId}
                    display={activePanel.seriesDisplay}
                    seriesLabel={desc?.shortLabel}
                    onChange={onDisplayChange}
                    layout={activePanel.layout}
                    sharedOverlayAxis={
                      activePanel.layout === "overlay" &&
                      activePanel.series.length > 1
                    }
                    compareAvailable={source?.compareValues != null}
                    panelDefaults={{
                      trendline: activePanel.trendline,
                      scaleMode: activePanel.scaleMode,
                      gapMode: activePanel.gapMode,
                      compareMode: activePanelData?.compare,
                    }}
                    isBarSeries={bar}
                    isModeledTrend={isModeledTrendMetric(req.metric)}
                    gapBridgeEligible={
                      source && isGapBridgeEligible(source, bar)
                    }
                  />
                )}
                {desc?.supportedGroupBys.includes("catalogSpec") &&
                catalogSpecTables &&
                onUpdateCatalogSpec ? (
                  <div className="mt-2">
                    <CatalogSpecControls
                      request={req}
                      tables={catalogSpecTables}
                      onChange={(next) => onUpdateCatalogSpec(idx, next)}
                    />
                  </div>
                ) : null}
                {/* Ordered breakdown dimensions (up to 3) */}
                {supportedGroups.length > 0 ? (
                  <div className="mt-2 flex flex-wrap items-center gap-1">
                    {dims.map((dim, dimIdx) => (
                      <span
                        key={dim}
                        className="inline-flex h-5 items-center gap-0.5 rounded-chip border border-hairline bg-sheet px-1.5 text-2xs text-foreground"
                      >
                        <span className="font-mono text-muted-foreground tabular-nums">
                          {dimIdx + 1}.
                        </span>
                        <span>{EXPLORE_GROUP_BY_LABELS[dim]}</span>
                        {dimIdx > 0 ? (
                          <button
                            type="button"
                            onClick={() => {
                              const next = [...dims];
                              const prev = next[dimIdx - 1]!;
                              next[dimIdx - 1] = dim;
                              next[dimIdx] = prev;
                              onUpdateSeriesDimensions(idx, next);
                            }}
                            aria-label={`Move ${EXPLORE_GROUP_BY_LABELS[dim]} earlier`}
                            className="inline-flex size-3.5 items-center justify-center rounded-chip text-muted-foreground hover:bg-well hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                          >
                            <MoveUpIcon
                              className="size-2.5"
                              aria-hidden="true"
                            />
                          </button>
                        ) : null}
                        <button
                          type="button"
                          onClick={() =>
                            onUpdateSeriesDimensions(
                              idx,
                              dims.filter((d) => d !== dim),
                            )
                          }
                          aria-label={`Remove ${EXPLORE_GROUP_BY_LABELS[dim]} breakdown`}
                          className="inline-flex size-3.5 items-center justify-center rounded-chip text-muted-foreground hover:bg-well hover:text-destructive focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          <CloseIcon className="size-2.5" aria-hidden="true" />
                        </button>
                      </span>
                    ))}

                    {dims.length < MAX_DIMENSIONS &&
                    availableGroups.length > 0 ? (
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          aria-label={`Break down ${desc?.shortLabel ?? req.metric}`}
                          className="inline-flex h-5 items-center gap-0.5 rounded-chip px-1.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-well hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          <AddIcon className="size-2.5" aria-hidden="true" />
                          <span>
                            {dims.length === 0 ? "Break down" : "Dimension"}
                          </span>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start">
                          {availableGroups.map((g) => (
                            <DropdownMenuItem
                              key={g}
                              onClick={() =>
                                onUpdateSeriesDimensions(idx, [...dims, g])
                              }
                            >
                              by {EXPLORE_GROUP_BY_LABELS[g]}
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    ) : dims.length >= MAX_DIMENSIONS ? (
                      <span className="text-2xs text-muted-foreground">
                        Max {MAX_DIMENSIONS}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </Stack>
      </section>

      {/* Linked panels list (multi-panel layouts) */}
      {panels.length > 1 ? (
        <section aria-label="Linked panels" className="p-3">
          <h2 className="mb-2 text-xs font-semibold text-foreground-strong">
            Panels
          </h2>
          <Stack gap="xs">
            {panels.map((panel, index) => {
              const isActive = panel.id === activePanel.id;
              const unaffectedCount = unaffectedByPanelId.get(panel.id) ?? 0;
              const effectiveG = panel.granularity ?? sharedGranularity;
              return (
                <div
                  key={panel.id}
                  className={cn(
                    "flex items-center justify-between gap-1.5 rounded-control border px-2 py-1.5 transition-colors",
                    isActive
                      ? "border-foreground-strong/30 bg-well"
                      : "border-hairline bg-sheet hover:bg-well/60",
                  )}
                >
                  <button
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => onSelectPanel(panel.id)}
                    className="min-w-0 flex-1 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <div className="truncate text-xs font-medium text-foreground-strong">
                      {index === 0 ? "Main · " : `Panel ${index + 1} · `}
                      {panelDisplayTitle(panel, presets, metricById)}
                    </div>
                    <div className="flex flex-wrap items-center gap-1 text-2xs text-muted-foreground">
                      <span>{EXPLORE_GRANULARITY_LABELS[effectiveG]}</span>
                      {unaffectedCount > 0 ? (
                        <Badge variant="outline" size="xs">
                          Unfiltered
                        </Badge>
                      ) : null}
                    </div>
                  </button>
                  {index > 0 ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      aria-label={`Swap panel ${index + 1} with main`}
                      onClick={() => onSwapPanelWithMain(index)}
                      className="shrink-0 px-1.5"
                    >
                      <SortIcon className="size-3" aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </Stack>
        </section>
      ) : null}

      {/* Domain quick starters */}
      {domainStarters.length > 0 ? (
        <section aria-label="Related starters" className="p-3">
          <Row justify="between" align="center" className="mb-2">
            <h2 className="text-xs font-semibold text-foreground-strong">
              Starters
            </h2>
            <button
              type="button"
              onClick={onOpenAllStarters}
              className="text-2xs font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              Browse all
            </button>
          </Row>
          <ul className="space-y-1">
            {domainStarters.slice(0, 4).map((item) => {
              const isCurrent = item.preset.id === activePanel.presetId;
              return (
                <li key={item.preset.id}>
                  <button
                    type="button"
                    aria-pressed={isCurrent}
                    onClick={() => onApplyStarter(item.preset)}
                    className={cn(
                      "w-full rounded-control px-2 py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                      isCurrent ? "bg-well" : "hover:bg-well/70",
                    )}
                  >
                    <div className="truncate text-xs font-medium text-foreground-strong">
                      {item.preset.title}
                    </div>
                    <div className="truncate text-2xs text-muted-foreground">
                      {item.unitSummary || item.preset.subtitle}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );

  return (
    <aside
      aria-label="Explore watchlist"
      className="w-full shrink-0 rounded-sheet border border-border bg-sheet lg:w-64"
    >
      {/* Mobile compact toggle */}
      <div className="flex items-center justify-between px-3 py-2 lg:hidden">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-xs font-semibold text-foreground-strong">
            Watchlist
          </span>
          <span className="truncate text-2xs text-muted-foreground">
            {activePanel.series
              .map((s) => metricById.get(s.metric)?.shortLabel ?? s.metric)
              .join(" · ")}
          </span>
        </div>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-expanded={mobileOpen}
          onClick={() => setMobileOpen((prev) => !prev)}
        >
          <span>{mobileOpen ? "Hide" : "Show"}</span>
          <ChevronDownIcon
            className={cn(
              "size-3 transition-transform",
              mobileOpen ? "rotate-180" : "",
            )}
            aria-hidden="true"
          />
        </Button>
      </div>

      <div
        className={cn(
          mobileOpen ? "block border-t border-border" : "hidden",
          "lg:block lg:border-t-0",
        )}
      >
        {content}
      </div>
    </aside>
  );
}
