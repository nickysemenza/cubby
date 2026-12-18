import type { PlotGroupBy, PlotSeriesOut } from "@cubby/schemas/plot";
import { cn } from "cn";
import { type ReactNode, useMemo } from "react";

import { resolvePlotSeriesStyle, useChartTokens } from "~/lib/chart-theme";
import {
  ChartInlineLegend,
  type ChartInlineLegendItem,
} from "~/ui/data-ink/chart-card";
import {
  SeriesCursorProvider,
  useSeriesCursor,
} from "~/ui/data-ink/series-cursor";
import { Picker } from "~/ui/forms/picker";
import { CloseIcon } from "~/ui/icons/close.gen";
import { TableIcon } from "~/ui/icons/table.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { ExploreHighlight } from "./explore-state";
import {
  PlotCanvas,
  type BreakdownDisplayMode,
  type PlotCanvasProps,
  type PlotInspectTarget,
} from "./plot-canvas";
import {
  FACET_DISPLAY_LABELS,
  assignFacetRole,
  facetDimensionLabel,
  resolveFacetPlan,
  swapFacetColorAndPanel,
  type FacetPane,
} from "./plot-facets-model";
import type { PlotFacetDisplayMode, PlotFacetState } from "./plot-facets-state";

export interface PlotFacetsProps {
  canvas: PlotCanvasProps;
  state?: PlotFacetState;
  onChange: (next: PlotFacetState) => void;
}

/**
 * Join the nearest `SeriesCursorProvider` (e.g. ExploreWorkbench's shared desk
 * cursor) or own one so all small-multiple panes scrub and pin in lockstep.
 */
function PlotFacetCursorScope({
  periods,
  children,
}: {
  periods: readonly string[];
  children: ReactNode;
}) {
  const { shared } = useSeriesCursor(() => true);
  return shared ? (
    children
  ) : (
    <SeriesCursorProvider periods={periods}>{children}</SeriesCursorProvider>
  );
}

/**
 * Restore the untouched original server `PlotSeriesOut` on clicks/drills so
 * callers always receive exact IDs, full paths, roles, and drill filters.
 */
function restoreOriginalTarget(
  target: PlotInspectTarget,
  originalById: ReadonlyMap<string, PlotSeriesOut>,
): PlotInspectTarget {
  const original = originalById.get(target.series.id);
  if (!original || original === target.series) return target;
  return { ...target, series: original };
}

/**
 * Adapt desk `highlight` for one pane: if the highlighted series lives in this
 * pane (same `id`), bind `highlight.series` to this pane's display clone so
 * exact-reference matching (including `Other`) succeeds without leaking to
 * unrelated panes.
 */
function resolvePaneHighlight(
  highlight: ExploreHighlight | null | undefined,
  paneSeries: readonly PlotSeriesOut[],
): ExploreHighlight | null | undefined {
  if (!highlight) return highlight;
  const localMatch = paneSeries.find((s) => s.id === highlight.series.id);
  if (!localMatch) return highlight;
  return { ...highlight, series: localMatch };
}

function paneSubtitle(
  pane: FacetPane,
  choiceDim: PlotGroupBy | null,
  activeChoiceLabel: string | null,
): string | undefined {
  const parts: string[] = [];
  if (pane.kind === "other") parts.push("Remainder");
  else if (pane.kind === "missing") parts.push("Missing");
  if (choiceDim && activeChoiceLabel) {
    parts.push(`${facetDimensionLabel(choiceDim)}: ${activeChoiceLabel}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function sanitizeSlug(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-|-$/g, "") || "pane";
}

function paneCsvFilename(
  base: string | undefined,
  paneKey: string,
): string | undefined {
  if (!base) return undefined;
  const slug = sanitizeSlug(paneKey);
  return base.endsWith(".csv")
    ? `${base.slice(0, -4)}-${slug}.csv`
    : `${base}-${slug}`;
}

function breakdownModeToFacetDisplay(
  mode: BreakdownDisplayMode,
): PlotFacetDisplayMode {
  if (mode === "amount") return "volume";
  if (mode === "percent") return "share";
  return "overlay";
}

/**
 * Guided small-multiple view for multi-dimensional `PlotSeriesOut.path` queries:
 * one dimension controls shared color across panes, a second splits synchronized
 * `PlotCanvas` small multiples, and an optional third dimension is narrowed by
 * an explicit choice.
 */
export function PlotFacets({ canvas, state, onChange }: PlotFacetsProps) {
  const tokens = useChartTokens();
  const periods = useMemo(
    () => canvas.data.buckets.map((b) => b.key),
    [canvas.data.buckets],
  );

  const effectiveScaleMode = canvas.scaleMode ?? canvas.defaultScaleMode;
  const effectiveTrendline = canvas.trendline ?? canvas.defaultTrendline;

  const plan = useMemo(
    () =>
      resolveFacetPlan(canvas.data, state, {
        negativeKeys: canvas.negativeKeys,
        scaleMode: effectiveScaleMode,
        trendline: effectiveTrendline,
        seriesDisplay: canvas.seriesDisplay,
        hideRemainder: canvas.hideRemainder,
        showNetLine: canvas.showNetLine,
        averageLine: canvas.averageLine,
        yAxisInterval: canvas.yAxisInterval,
      }),
    [
      canvas.data,
      state,
      canvas.negativeKeys,
      effectiveScaleMode,
      effectiveTrendline,
      canvas.seriesDisplay,
      canvas.hideRemainder,
      canvas.showNetLine,
      canvas.averageLine,
      canvas.yAxisInterval,
    ],
  );

  const legendItems = useMemo<ChartInlineLegendItem[]>(() => {
    if (!plan.eligible) return [];
    return plan.colors.map((c) => {
      const style = resolvePlotSeriesStyle(
        { role: c.role, rank: c.colorRank, semanticTone: c.semanticTone },
        tokens,
      );
      return {
        key: c.colorKey,
        color: style.color,
        pattern: style.pattern ?? undefined,
        label:
          c.kind === "named" ? (
            c.label
          ) : (
            <span className="inline-flex items-center gap-1">
              <span>{c.label}</span>
              <Badge variant="secondary" size="xs">
                {c.kind === "other" ? "Remainder" : "Missing"}
              </Badge>
            </span>
          ),
      };
    });
  }, [plan, tokens]);

  // Relationship mode or non-multi-dimensional queries render raw PlotCanvas directly.
  if (canvas.layout === "scatter" || !plan.eligible) {
    return <PlotCanvas {...canvas} />;
  }

  // User cleared guided facets back to raw plot: keep a one-click path back.
  if (state?.raw) {
    return (
      <PlotCanvas
        {...canvas}
        headerControls={
          <Row gap="xs" className="flex-wrap">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onChange({ ...state, raw: false })}
            >
              Guided facets
            </Button>
            {canvas.headerControls}
          </Row>
        }
      />
    );
  }

  const dimOptions = plan.dimensions.map((d) => ({
    value: d,
    label: facetDimensionLabel(d),
  }));

  const paneHeight = Math.min(canvas.height ?? 320, 220);

  return (
    <Stack
      gap="sm"
      data-slot="plot-facets"
      data-shared-y-scale={plan.sharedYScale.status}
    >
      {/* Shared header & role controls (rendered once above the synchronized grid). */}
      <Stack
        gap="xs"
        className="rounded-sheet border border-border bg-card p-3"
      >
        {(canvas.title || canvas.subtitle || canvas.headerControls) && (
          <Row justify="between" align="start" gap="sm" className="flex-wrap">
            <div className="min-w-0">
              {canvas.title ? (
                <h3 className="text-sm font-semibold text-foreground-strong">
                  {canvas.title}
                </h3>
              ) : null}
              {canvas.subtitle ? (
                <p className="text-xs text-muted-foreground">
                  {canvas.subtitle}
                </p>
              ) : null}
            </div>
            {canvas.headerControls ? (
              <div className="shrink-0">{canvas.headerControls}</div>
            ) : null}
          </Row>
        )}

        <Row
          justify="between"
          align="center"
          gap="xs"
          className="flex-wrap border-t border-border/60 pt-2"
        >
          {/* Role assignment & swap controls */}
          <Row gap="xs" align="center" className="flex-wrap">
            {plan.roles.choice === null ? (
              <>
                <span className="text-xs text-muted-foreground">
                  Color:{" "}
                  <strong className="font-medium text-foreground-strong">
                    {facetDimensionLabel(plan.roles.color)}
                  </strong>
                </span>
                <span
                  aria-hidden="true"
                  className="text-xs text-muted-foreground"
                >
                  ·
                </span>
                <span className="text-xs text-muted-foreground">
                  Panels:{" "}
                  <strong className="font-medium text-foreground-strong">
                    {facetDimensionLabel(plan.roles.panel)}
                  </strong>
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    onChange(swapFacetColorAndPanel(plan.roles, state))
                  }
                >
                  Swap roles
                </Button>
              </>
            ) : (
              <>
                <Row gap="xs" align="center">
                  <span className="text-xs text-muted-foreground">Color</span>
                  <Picker
                    mode="choose"
                    compact
                    label="Color dimension"
                    value={plan.roles.color}
                    options={dimOptions}
                    onValueChange={(val) => {
                      if (!val) return;
                      onChange(
                        assignFacetRole(
                          plan.roles,
                          "color",
                          val as PlotGroupBy,
                          state,
                        ),
                      );
                    }}
                  />
                </Row>
                <Row gap="xs" align="center">
                  <span className="text-xs text-muted-foreground">Panels</span>
                  <Picker
                    mode="choose"
                    compact
                    label="Panel dimension"
                    value={plan.roles.panel}
                    options={dimOptions}
                    onValueChange={(val) => {
                      if (!val) return;
                      onChange(
                        assignFacetRole(
                          plan.roles,
                          "panel",
                          val as PlotGroupBy,
                          state,
                        ),
                      );
                    }}
                  />
                </Row>
                <Row gap="xs" align="center">
                  <span className="text-xs text-muted-foreground">Slice</span>
                  <Picker
                    mode="choose"
                    compact
                    label="Slice dimension"
                    value={plan.roles.choice}
                    options={dimOptions}
                    onValueChange={(val) => {
                      if (!val) return;
                      onChange(
                        assignFacetRole(
                          plan.roles,
                          "choice",
                          val as PlotGroupBy,
                          state,
                        ),
                      );
                    }}
                  />
                </Row>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    onChange(swapFacetColorAndPanel(plan.roles, state))
                  }
                >
                  Swap roles
                </Button>
                {plan.choiceOptions.length > 0 && plan.activeChoiceKey ? (
                  <Row gap="xs" align="center">
                    <span className="text-xs text-muted-foreground">
                      {facetDimensionLabel(plan.roles.choice)}
                    </span>
                    <Picker
                      mode="choose"
                      compact
                      label={`${facetDimensionLabel(plan.roles.choice)} choice`}
                      value={plan.activeChoiceKey}
                      options={plan.choiceOptions.map((opt) => ({
                        value: opt.key,
                        label:
                          opt.kind === "other"
                            ? `${opt.label} (Remainder)`
                            : opt.kind === "missing"
                              ? `${opt.label} (Missing)`
                              : opt.label,
                      }))}
                      onValueChange={(val) => {
                        if (!val || !plan.roles.choice) return;
                        onChange({
                          ...state,
                          raw: false,
                          color: plan.roles.color,
                          panel: plan.roles.panel,
                          choice: plan.roles.choice,
                          choiceKey: val,
                        });
                      }}
                    />
                  </Row>
                ) : null}
              </>
            )}
          </Row>

          {/* Meaningful display mode picker + clear back to raw plot */}
          <Row gap="xs" align="center" className="flex-wrap">
            {plan.availableDisplayModes.length > 1 ? (
              <Picker
                mode="segmented"
                compact
                label="Facet display mode"
                value={plan.displayMode}
                options={plan.availableDisplayModes.map((mode) => ({
                  value: mode,
                  label: FACET_DISPLAY_LABELS[mode],
                }))}
                onValueChange={(val) => {
                  if (!val) return;
                  onChange({
                    ...state,
                    raw: false,
                    color: plan.roles.color,
                    panel: plan.roles.panel,
                    ...(plan.roles.choice ? { choice: plan.roles.choice } : {}),
                    display: val as PlotFacetDisplayMode,
                  });
                }}
              />
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => onChange({ raw: true })}
            >
              <CloseIcon aria-hidden="true" className="size-3" />
              Raw plot
            </Button>
          </Row>
        </Row>

        {/* Shared color key across all panes */}
        <ChartInlineLegend items={legendItems} className="pt-0.5" />

        {/* Plain-language exception when focus or log requires local Y scales */}
        {plan.sharedYScale.reason ? (
          <p
            data-slot="plot-facets-scale-note"
            className="text-xs text-muted-foreground"
          >
            {plan.sharedYScale.reason}
          </p>
        ) : null}

        {/* Exact density cap ledger cue */}
        {plan.density.isCapped && plan.density.message ? (
          <output className="flex items-center gap-1.5 rounded-md bg-muted/50 px-2.5 py-1.5 text-xs text-muted-foreground">
            <TableIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span>{plan.density.message}</span>
          </output>
        ) : null}
      </Stack>

      {/* Synchronized small-multiple PlotCanvas panes */}
      <PlotFacetCursorScope periods={periods}>
        <div
          className={cn(
            "grid grid-cols-1 gap-3",
            plan.panes.length > 1 ? "md:grid-cols-2" : "",
          )}
        >
          {plan.panes.map((pane) => (
            <div
              key={pane.key}
              data-slot="plot-facet-pane"
              data-facet-pane={pane.key}
              className="min-w-0"
            >
              <PlotCanvas
                {...canvas}
                data={pane.data}
                layout={plan.canvasLayout}
                breakdownMode={plan.canvasBreakdownMode}
                sharedYExtent={plan.sharedYScale.extent}
                onBreakdownModeChange={(nextMode) => {
                  const mapped = breakdownModeToFacetDisplay(nextMode);
                  if (!plan.availableDisplayModes.includes(mapped)) return;
                  onChange({
                    ...state,
                    raw: false,
                    color: plan.roles.color,
                    panel: plan.roles.panel,
                    ...(plan.roles.choice ? { choice: plan.roles.choice } : {}),
                    display: mapped,
                  });
                }}
                title={pane.label}
                subtitle={paneSubtitle(
                  pane,
                  plan.roles.choice,
                  plan.activeChoiceLabel,
                )}
                height={paneHeight}
                headerControls={undefined}
                footer={undefined}
                highlight={resolvePaneHighlight(canvas.highlight, pane.series)}
                onSeriesClick={
                  canvas.onSeriesClick
                    ? (target) =>
                        canvas.onSeriesClick?.(
                          restoreOriginalTarget(
                            target,
                            plan.originalSeriesById,
                          ),
                        )
                    : undefined
                }
                onInspect={
                  canvas.onInspect
                    ? (target) =>
                        canvas.onInspect?.(
                          restoreOriginalTarget(
                            target,
                            plan.originalSeriesById,
                          ),
                        )
                    : undefined
                }
                csvFilename={paneCsvFilename(canvas.csvFilename, pane.key)}
              />
            </div>
          ))}
        </div>
      </PlotFacetCursorScope>

      {canvas.footer ? <div>{canvas.footer}</div> : null}
    </Stack>
  );
}
