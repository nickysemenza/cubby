import type {
  PlotBucket,
  PlotQueryOutput,
  PlotSeriesOut,
  PlotUnit,
} from "@cubby/schemas/plot";
import { useMemo, useState } from "react";

import {
  orchardAxisStyle,
  orchardBaseOption,
  orchardTooltipOption,
  tooltipRowsHtml,
  type ChartTokens,
} from "~/lib/chart-theme";
import { formatCount, formatPercent } from "~/lib/number-format";
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import {
  EChart,
  type EChartClickEvent,
  type EChartsCoreOption,
} from "~/ui/data-ink/echarts";
import { Picker } from "~/ui/forms/picker";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { EmptyState } from "~/ui/primitives/empty-state";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  formatPlotAxisTick,
  formatPlotValue,
  plotUnitLabel,
} from "./plot-format";
import { seriesDisplayLabel } from "./plot-legend";
import type { PlotSeriesStyle } from "./plot-options";
import {
  analyzeRelationship,
  type RelationshipAnalysis,
  type RelationshipPair,
  type RelationshipTransform,
} from "./plot-statistics";

export type PlotRelationshipViewMode = "scatter" | "paired_lanes";

/**
 * Controlled URL-serializable state for Relationship mode.
 * Root / ExploreWorkbench can persist these fields directly in search params.
 */
export interface PlotRelationshipState {
  xSeriesId?: string;
  ySeriesId?: string;
  /** Integer bucket offset: `yBucketIndex = xBucketIndex + lag`. */
  lag?: number;
  transform?: RelationshipTransform;
  showFit?: boolean;
  excludePartial?: boolean;
  view?: PlotRelationshipViewMode;
}

export interface PlotRelationshipContext {
  memberLabel?: string;
  dateBasis?: string;
}

export interface PlotRelationshipPairInspection {
  xSeries: PlotSeriesOut;
  ySeries: PlotSeriesOut;
  xBucketIndex: number;
  yBucketIndex: number;
  xBucket: PlotBucket;
  yBucket: PlotBucket;
  pair: RelationshipPair;
}

export interface PlotRelationshipViewProps {
  data: PlotQueryOutput;
  plotted: readonly PlotSeriesOut[];
  tokens: ChartTokens;
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  height?: number;
  value?: PlotRelationshipState;
  onChange?: (next: PlotRelationshipState) => void;
  context?: PlotRelationshipContext;
  onInspectPair?: (target: PlotRelationshipPairInspection) => void;
  onInspectSeries?: (series: PlotSeriesOut, bucketIndex: number) => void;
}

const MAX_LAG = 7;

/** Pick default pair: prefer observed sleep + scale weight when both exist. */
export function resolveDefaultRelationshipPair(
  plotted: readonly PlotSeriesOut[],
  requestedXId?: string,
  requestedYId?: string,
): { xSeries: PlotSeriesOut | null; ySeries: PlotSeriesOut | null } {
  if (plotted.length < 2) {
    return { xSeries: plotted[0] ?? null, ySeries: null };
  }
  const byId = new Map(plotted.map((s) => [s.id, s]));
  const explicitX = requestedXId ? byId.get(requestedXId) : undefined;
  const explicitY = requestedYId ? byId.get(requestedYId) : undefined;
  if (explicitX && explicitY && explicitX.id !== explicitY.id) {
    return { xSeries: explicitX, ySeries: explicitY };
  }
  const sleep = plotted.find((s) => s.metric === "health.sleep_duration");
  const scaleWeight = plotted.find((s) => s.metric === "coaching.scale_weight");
  if (!explicitX && !explicitY && sleep && scaleWeight) {
    return { xSeries: sleep, ySeries: scaleWeight };
  }
  const xSeries = explicitX ?? plotted[0]!;
  const ySeries =
    explicitY && explicitY.id !== xSeries.id
      ? explicitY
      : (plotted.find((s) => s.id !== xSeries.id) ?? plotted[1]!);
  return { xSeries, ySeries };
}

function formatSignedNumber(value: number, decimals = 2): string {
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}${formatCount(Math.abs(value), decimals)}`;
}

function formatRelationshipValue(
  value: number,
  unit: PlotUnit,
  transform: RelationshipTransform,
): string {
  if (transform === "levels") {
    return formatPlotValue(value, unit);
  }
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}${formatPlotValue(Math.abs(value), unit)}`;
}

function formatSlopeInUnits(
  slope: number,
  xUnit: PlotUnit,
  yUnit: PlotUnit,
): string {
  const scaledSlope = yUnit === "currency_cents" ? slope / 100 : slope;
  const yText = yUnit === "currency_cents" ? "$" : plotUnitLabel(yUnit);
  const xText = plotUnitLabel(xUnit);
  return `${formatSignedNumber(scaledSlope, 2)} ${yText} per ${xText}`;
}

function defaultDateBasisLabel(
  granularity: PlotQueryOutput["granularity"],
): string {
  if (granularity === "day") return "Household day";
  if (granularity === "week") return "Household week";
  return "Household month";
}

function buildRelationshipScatterOption(opts: {
  analysis: RelationshipAnalysis;
  xSeries: PlotSeriesOut;
  ySeries: PlotSeriesOut;
  transform: RelationshipTransform;
  showFit: boolean;
  selectedIndex: number | null;
  tokens: ChartTokens;
  xColor: string;
  yColor: string;
}): EChartsCoreOption {
  const {
    analysis,
    xSeries,
    ySeries,
    transform,
    showFit,
    selectedIndex,
    tokens,
    xColor,
  } = opts;
  const base = orchardBaseOption(tokens);
  const axis = orchardAxisStyle(tokens);
  const xName =
    transform === "change"
      ? `Δ ${seriesDisplayLabel(xSeries)} (${plotUnitLabel(xSeries.unit)})`
      : `${seriesDisplayLabel(xSeries)} (${plotUnitLabel(xSeries.unit)})`;
  const yName =
    transform === "change"
      ? `Δ ${seriesDisplayLabel(ySeries)} (${plotUnitLabel(ySeries.unit)})`
      : `${seriesDisplayLabel(ySeries)} (${plotUnitLabel(ySeries.unit)})`;

  const scatterData = analysis.pairs.map((pair, pairIndex) => {
    const isSelected = selectedIndex === pairIndex;
    return {
      value: [pair.x, pair.y],
      pairIndex,
      xBucketIndex: pair.xBucketIndex,
      yBucketIndex: pair.yBucketIndex,
      symbolSize: isSelected ? 13 : pair.isOutlier ? 11 : 9,
      itemStyle: pair.isOutlier
        ? {
            color: tokens.card,
            borderColor: tokens.destructive,
            borderWidth: isSelected ? 2.5 : 2,
          }
        : isSelected
          ? {
              color: xColor,
              borderColor: tokens.foregroundStrong,
              borderWidth: 2,
            }
          : {
              color: xColor,
              opacity: 0.82,
            },
    };
  });

  const series: Array<Record<string, unknown>> = [
    {
      id: "relationship-scatter",
      name: "Paired observations",
      type: "scatter",
      data: scatterData,
    },
  ];

  if (showFit && analysis.ols) {
    const { xMin, xMax, predict, rSquared } = analysis.ols;
    series.push({
      id: "relationship-ols-fit",
      name: `OLS fit (R² = ${formatCount(rSquared, 2)})`,
      type: "line",
      silent: true,
      showSymbol: false,
      lineStyle: {
        color: tokens.foregroundStrong,
        width: 1.75,
        type: [6, 4],
      },
      data: [
        [xMin, predict(xMin)],
        [xMax, predict(xMax)],
      ],
    });
  }

  const nameTextStyle = {
    color: tokens.mutedForeground,
    fontFamily: tokens.fontSans,
    fontSize: 11,
  };

  return {
    ...base,
    grid: { left: 66, right: 24, top: 24, bottom: 44, containLabel: false },
    tooltip: {
      ...orchardTooltipOption(tokens),
      trigger: "item",
      formatter: (params: { data?: { pairIndex?: number } }) => {
        const idx = params.data?.pairIndex;
        if (typeof idx !== "number") return "";
        const pair = analysis.pairs[idx];
        if (!pair) return "";
        const heading =
          pair.xBucket.key === pair.yBucket.key
            ? pair.xBucket.label
            : `${pair.xBucket.label} → ${pair.yBucket.label}`;
        const rows = [
          {
            label: `${seriesDisplayLabel(xSeries)} (${plotUnitLabel(xSeries.unit)})`,
            value: formatRelationshipValue(pair.x, xSeries.unit, transform),
            color: xColor,
            detail:
              transform === "change"
                ? `Level: ${formatPlotValue(pair.rawX, xSeries.unit)}`
                : undefined,
          },
          {
            label: `${seriesDisplayLabel(ySeries)} (${plotUnitLabel(ySeries.unit)})`,
            value: formatRelationshipValue(pair.y, ySeries.unit, transform),
            color: opts.yColor,
            detail:
              transform === "change"
                ? `Level: ${formatPlotValue(pair.rawY, ySeries.unit)}`
                : undefined,
          },
        ];
        return tooltipRowsHtml(
          pair.isOutlier ? `${heading} · outlier` : heading,
          rows,
          tokens,
        );
      },
    },
    xAxis: {
      ...axis,
      type: "value",
      scale: true,
      name: xName,
      nameLocation: "middle",
      nameGap: 28,
      nameTextStyle,
      axisLabel: {
        ...axis.axisLabel,
        formatter: (v: number) => formatPlotAxisTick(v, xSeries.unit),
      },
    },
    yAxis: {
      ...axis,
      type: "value",
      scale: true,
      name: yName,
      nameTextStyle,
      axisLabel: {
        ...axis.axisLabel,
        formatter: (v: number) => formatPlotAxisTick(v, ySeries.unit),
      },
    },
    series,
  };
}

function buildPairedLaneOption(opts: {
  analysis: RelationshipAnalysis;
  series: PlotSeriesOut;
  which: "x" | "y";
  transform: RelationshipTransform;
  tokens: ChartTokens;
  color: string;
  showXAxisLabel: boolean;
}): EChartsCoreOption {
  const { analysis, series, which, transform, tokens, color } = opts;
  const base = orchardBaseOption(tokens);
  const axis = orchardAxisStyle(tokens);
  const labels = analysis.pairs.map((p) =>
    which === "x" ? p.xBucket.label : p.yBucket.label,
  );
  const values = analysis.pairs.map((p) => (which === "x" ? p.x : p.y));
  return {
    ...base,
    grid: {
      left: 58,
      right: 18,
      top: 10,
      bottom: opts.showXAxisLabel ? 24 : 8,
      containLabel: false,
    },
    tooltip: {
      ...orchardTooltipOption(tokens),
      trigger: "axis",
      formatter: (
        params: Array<{ dataIndex?: number }> | { dataIndex?: number },
      ) => {
        const first = Array.isArray(params) ? params[0] : params;
        const idx = first?.dataIndex;
        if (typeof idx !== "number") return "";
        const pair = analysis.pairs[idx];
        if (!pair) return "";
        const bucket = which === "x" ? pair.xBucket : pair.yBucket;
        const value = which === "x" ? pair.x : pair.y;
        return tooltipRowsHtml(
          bucket.label,
          [
            {
              label: `${seriesDisplayLabel(series)} (${plotUnitLabel(series.unit)})`,
              value: formatRelationshipValue(value, series.unit, transform),
              color,
            },
          ],
          tokens,
        );
      },
    },
    xAxis: {
      ...axis,
      type: "category",
      data: labels,
      splitLine: { show: false },
      axisLabel: { ...axis.axisLabel, show: opts.showXAxisLabel },
    },
    yAxis: {
      ...axis,
      type: "value",
      scale: true,
      splitNumber: 3,
      axisLabel: {
        ...axis.axisLabel,
        formatter: (v: number) => formatPlotAxisTick(v, series.unit),
      },
    },
    series: [
      {
        id: `paired-lane-${which}`,
        name: series.label,
        type: "line",
        smooth: 0,
        showSymbol: analysis.pairs.length <= 24,
        symbolSize: 5,
        lineStyle: { color, width: 2 },
        itemStyle: { color },
        data: values,
      },
    ],
  };
}

function SeriesPickerMenu({
  label,
  selected,
  options,
  styles,
  onSelect,
}: {
  label: string;
  selected: PlotSeriesOut;
  options: readonly PlotSeriesOut[];
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  onSelect: (id: string) => void;
}) {
  const style = styles.get(selected.id);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-label={label}
            className="gap-1.5 font-sans"
          />
        }
      >
        <span className="text-muted-foreground">{label}:</span>
        <ChartSwatch color={style?.color ?? "var(--muted-foreground)"} />
        <span className="max-w-[160px] truncate text-foreground-strong">
          {seriesDisplayLabel(selected)}
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {options.map((s) => {
          const itemStyle = styles.get(s.id);
          return (
            <DropdownMenuItem key={s.id} onClick={() => onSelect(s.id)}>
              <ChartSwatch
                color={itemStyle?.color ?? "var(--muted-foreground)"}
              />
              <span>{seriesDisplayLabel(s)}</span>
              <span className="ml-auto font-mono text-2xs text-muted-foreground">
                {plotUnitLabel(s.unit)}
              </span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function formatExclusionParts(
  analysis: RelationshipAnalysis,
  xSeries: PlotSeriesOut,
  ySeries: PlotSeriesOut,
): string[] {
  const parts: string[] = [];
  if (analysis.exclusions.missingX > 0) {
    parts.push(
      `${formatCount(analysis.exclusions.missingX)} missing ${xSeries.label}`,
    );
  }
  if (analysis.exclusions.missingY > 0) {
    parts.push(
      `${formatCount(analysis.exclusions.missingY)} missing ${ySeries.label}`,
    );
  }
  if (analysis.exclusions.missingBoth > 0) {
    parts.push(`${formatCount(analysis.exclusions.missingBoth)} missing both`);
  }
  if (analysis.exclusions.excludedPartial > 0) {
    parts.push(
      `${formatCount(analysis.exclusions.excludedPartial)} partial excluded`,
    );
  }
  if (analysis.exclusions.excludedOutOfRangeLag > 0) {
    parts.push(
      `${formatCount(analysis.exclusions.excludedOutOfRangeLag)} outside lag window`,
    );
  }
  return parts;
}

function RelationshipStatsStrip({
  analysis,
  xSeries,
  ySeries,
}: {
  analysis: RelationshipAnalysis;
  xSeries: PlotSeriesOut;
  ySeries: PlotSeriesOut;
}) {
  const exclusionParts = formatExclusionParts(analysis, xSeries, ySeries);
  return (
    <>
      <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1.5 text-xs">
        <div>
          <span className="text-muted-foreground">Pearson r </span>
          <span className="font-mono font-medium text-foreground-strong tabular-nums">
            {analysis.pearsonR !== null
              ? formatSignedNumber(analysis.pearsonR, 2)
              : "—"}
          </span>
        </div>
        <div>
          <span className="text-muted-foreground">Spearman ρ </span>
          <span className="font-mono font-medium text-foreground-strong tabular-nums">
            {analysis.spearmanRho !== null
              ? formatSignedNumber(analysis.spearmanRho, 2)
              : "—"}
          </span>
        </div>
        <div>
          <span className="text-muted-foreground">OLS slope </span>
          <span className="font-mono font-medium text-foreground-strong tabular-nums">
            {analysis.ols
              ? formatSlopeInUnits(
                  analysis.ols.slope,
                  xSeries.unit,
                  ySeries.unit,
                )
              : "Suppressed"}
          </span>
        </div>
        {analysis.ols ? (
          <>
            <div>
              <span className="text-muted-foreground">Intercept </span>
              <span className="font-mono font-medium text-foreground-strong tabular-nums">
                {formatPlotValue(analysis.ols.intercept, ySeries.unit)}
              </span>
            </div>
            <div>
              <span className="text-muted-foreground">R² </span>
              <span className="font-mono font-medium text-foreground-strong tabular-nums">
                {formatCount(analysis.ols.rSquared, 2)}
              </span>
            </div>
          </>
        ) : null}
        <div className="ml-auto font-mono text-muted-foreground tabular-nums">
          {formatCount(analysis.exclusions.includedPairs)} /{" "}
          {formatCount(analysis.exclusions.totalAlignedCandidates)} pairs (
          {formatPercent(analysis.exclusions.coverageRatio, {
            maximumFractionDigits: 0,
          })}
          )
        </div>
      </div>

      {exclusionParts.length > 0 ? (
        <p className="text-2xs text-muted-foreground">
          Excluded: {exclusionParts.join(" · ")}
        </p>
      ) : null}
    </>
  );
}

function SelectedPairInspector({
  pair,
  xSeries,
  ySeries,
  transform,
  onInspectPair,
  onInspectSeries,
  onClear,
}: {
  pair: RelationshipPair;
  xSeries: PlotSeriesOut;
  ySeries: PlotSeriesOut;
  transform: RelationshipTransform;
  onInspectPair?: () => void;
  onInspectSeries?: (series: PlotSeriesOut, bucketIndex: number) => void;
  onClear: () => void;
}) {
  return (
    <section
      aria-label="Selected paired observation"
      className="flex flex-wrap items-center justify-between gap-2 rounded-well border border-border bg-well/60 px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="font-mono font-semibold text-foreground-strong tabular-nums">
          {pair.xBucket.key === pair.yBucket.key
            ? pair.xBucket.label
            : `${pair.xBucket.label} → ${pair.yBucket.label}`}
        </span>
        <span>
          <span className="text-muted-foreground">
            {seriesDisplayLabel(xSeries)}:{" "}
          </span>
          <span className="font-mono text-foreground tabular-nums">
            {formatRelationshipValue(pair.x, xSeries.unit, transform)}
          </span>
        </span>
        <span>
          <span className="text-muted-foreground">
            {seriesDisplayLabel(ySeries)}:{" "}
          </span>
          <span className="font-mono text-foreground tabular-nums">
            {formatRelationshipValue(pair.y, ySeries.unit, transform)}
          </span>
        </span>
        {pair.isOutlier ? (
          <Badge variant="warning" size="xs">
            Outlier
          </Badge>
        ) : null}
      </div>
      <Row gap="xs" align="center">
        {onInspectPair ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onInspectPair}
          >
            Open both observations
          </Button>
        ) : null}
        {onInspectSeries && xSeries.drill ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="text-link"
            onClick={() => onInspectSeries(xSeries, pair.xBucketIndex)}
          >
            Open {xSeries.label}
          </Button>
        ) : null}
        {onInspectSeries && ySeries.drill ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="text-link"
            onClick={() => onInspectSeries(ySeries, pair.yBucketIndex)}
          >
            Open {ySeries.label}
          </Button>
        ) : null}
        <Button type="button" size="xs" variant="ghost" onClick={onClear}>
          Clear
        </Button>
      </Row>
    </section>
  );
}

function RelationshipMarginalsTable({
  analysis,
  xSeries,
  ySeries,
  xColor,
  yColor,
  transform,
}: {
  analysis: RelationshipAnalysis;
  xSeries: PlotSeriesOut;
  ySeries: PlotSeriesOut;
  xColor: string;
  yColor: string;
  transform: RelationshipTransform;
}) {
  if (!analysis.xSummary || !analysis.ySummary) return null;
  return (
    <div className="overflow-auto rounded-well border border-hairline">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Included-pair marginals</TableHead>
            <TableHead className="text-right">n</TableHead>
            <TableHead className="text-right">Min</TableHead>
            <TableHead className="text-right">Median</TableHead>
            <TableHead className="text-right">Mean</TableHead>
            <TableHead className="text-right">Max</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {[
            { series: xSeries, summary: analysis.xSummary, color: xColor },
            { series: ySeries, summary: analysis.ySummary, color: yColor },
          ].map(({ series: s, summary, color }) => (
            <TableRow key={s.id}>
              <TableCell className="text-xs">
                <span className="inline-flex items-center gap-1.5">
                  <ChartSwatch color={color} />
                  <span>{seriesDisplayLabel(s)}</span>
                </span>
              </TableCell>
              <TableCell className="text-right font-mono text-xs tabular-nums">
                {formatCount(summary.n)}
              </TableCell>
              <TableCell className="text-right font-mono text-xs tabular-nums">
                {formatRelationshipValue(summary.min, s.unit, transform)}
              </TableCell>
              <TableCell className="text-right font-mono text-xs tabular-nums">
                {formatRelationshipValue(summary.median, s.unit, transform)}
              </TableCell>
              <TableCell className="text-right font-mono text-xs tabular-nums">
                {formatRelationshipValue(summary.mean, s.unit, transform)}
              </TableCell>
              <TableCell className="text-right font-mono text-xs tabular-nums">
                {formatRelationshipValue(summary.max, s.unit, transform)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/**
 * Full Relationship mode for two explicit series: joint alignment by bucket,
 * lag with plain-language direction, Levels vs Change vs change, exact Pearson r,
 * Spearman ρ (tied ranks), bounded OLS fit on request, marginal summaries,
 * coverage/exclusion accounting, methodological cautions, and paired inspection.
 */
export function PlotRelationshipView({
  data,
  plotted,
  tokens,
  styles,
  height = 340,
  value,
  onChange,
  context,
  onInspectPair,
  onInspectSeries,
}: PlotRelationshipViewProps) {
  const [internal, setInternal] = useState<PlotRelationshipState>({});
  const [selectedPairIndex, setSelectedPairIndex] = useState<number | null>(
    null,
  );

  const state: PlotRelationshipState = value ?? internal;
  const updateState = (patch: Partial<PlotRelationshipState>) => {
    const next = { ...state, ...patch };
    if (onChange) onChange(next);
    else setInternal(next);
    setSelectedPairIndex(null);
  };

  const { xSeries, ySeries } = useMemo(
    () =>
      resolveDefaultRelationshipPair(plotted, state.xSeriesId, state.ySeriesId),
    [plotted, state.xSeriesId, state.ySeriesId],
  );

  const lag = Math.max(-MAX_LAG, Math.min(MAX_LAG, Math.trunc(state.lag ?? 0)));
  const transform: RelationshipTransform = state.transform ?? "levels";
  const showFit = state.showFit ?? false;
  const excludePartial = state.excludePartial ?? true;
  const viewMode: PlotRelationshipViewMode = state.view ?? "scatter";

  const analysis = useMemo(() => {
    if (!xSeries || !ySeries) return null;
    return analyzeRelationship({
      buckets: data.buckets,
      granularity: data.granularity,
      xSeries,
      ySeries,
      lag,
      transform,
      excludePartial,
    });
  }, [
    data.buckets,
    data.granularity,
    excludePartial,
    lag,
    transform,
    xSeries,
    ySeries,
  ]);

  const xColor =
    (xSeries ? styles.get(xSeries.id)?.color : undefined) ?? tokens.foreground;
  const yColor =
    (ySeries ? styles.get(ySeries.id)?.color : undefined) ??
    tokens.mutedForeground;

  const scatterOption = useMemo(() => {
    if (!analysis || !xSeries || !ySeries) return null;
    return buildRelationshipScatterOption({
      analysis,
      xSeries,
      ySeries,
      transform,
      showFit,
      selectedIndex: selectedPairIndex,
      tokens,
      xColor,
      yColor,
    });
  }, [
    analysis,
    selectedPairIndex,
    showFit,
    tokens,
    transform,
    xColor,
    xSeries,
    yColor,
    ySeries,
  ]);

  const pairedLaneOptions = useMemo(() => {
    if (!analysis || !xSeries || !ySeries || viewMode !== "paired_lanes") {
      return null;
    }
    return {
      x: buildPairedLaneOption({
        analysis,
        series: xSeries,
        which: "x",
        transform,
        tokens,
        color: xColor,
        showXAxisLabel: false,
      }),
      y: buildPairedLaneOption({
        analysis,
        series: ySeries,
        which: "y",
        transform,
        tokens,
        color: yColor,
        showXAxisLabel: true,
      }),
    };
  }, [analysis, tokens, transform, viewMode, xColor, xSeries, yColor, ySeries]);

  if (!xSeries || !ySeries || !analysis) {
    return (
      <EmptyState
        size="inline"
        description="Add a second measure to compare two series together."
      >
        Relationship mode needs two series
      </EmptyState>
    );
  }

  const hasPartialBuckets = data.buckets.some((b) => b.isPartial);
  const selectedPair =
    selectedPairIndex !== null
      ? (analysis.pairs[selectedPairIndex] ?? null)
      : null;
  const canShowFit = analysis.ols !== null;
  const dateBasis =
    context?.dateBasis ?? defaultDateBasisLabel(data.granularity);

  const handleScatterClick = (event: EChartClickEvent) => {
    const datum =
      typeof event.data === "object" && event.data !== null
        ? (event.data as { pairIndex?: unknown })
        : null;
    const idx =
      typeof datum?.pairIndex === "number" ? datum.pairIndex : event.dataIndex;
    if (typeof idx !== "number" || !analysis.pairs[idx]) return;
    setSelectedPairIndex((prev) => (prev === idx ? null : idx));
  };

  const inspectSelectedPair = (pair: RelationshipPair) => {
    onInspectPair?.({
      xSeries,
      ySeries,
      xBucketIndex: pair.xBucketIndex,
      yBucketIndex: pair.yBucketIndex,
      xBucket: pair.xBucket,
      yBucket: pair.yBucket,
      pair,
    });
  };

  return (
    <Stack gap="sm">
      {/* Pair selection & alignment controls */}
      <Row justify="between" align="center" className="flex-wrap gap-2">
        <Row gap="xs" align="center" className="flex-wrap">
          <SeriesPickerMenu
            label="X"
            selected={xSeries}
            options={plotted}
            styles={styles}
            onSelect={(id) =>
              updateState({
                xSeriesId: id,
                ySeriesId: id === ySeries.id ? xSeries.id : ySeries.id,
              })
            }
          />
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label="Swap X and Y series"
            onClick={() =>
              updateState({ xSeriesId: ySeries.id, ySeriesId: xSeries.id })
            }
          >
            Swap
          </Button>
          <SeriesPickerMenu
            label="Y"
            selected={ySeries}
            options={plotted}
            styles={styles}
            onSelect={(id) =>
              updateState({
                xSeriesId: id === xSeries.id ? ySeries.id : xSeries.id,
                ySeriesId: id,
              })
            }
          />
        </Row>

        <Row gap="xs" align="center" className="flex-wrap">
          <Picker
            mode="segmented"
            compact
            label="Relationship values"
            value={transform}
            onValueChange={(v) =>
              v && updateState({ transform: v as RelationshipTransform })
            }
            options={[
              { value: "levels", label: "Levels" },
              { value: "change", label: "Change vs change" },
            ]}
          />
          <Picker
            mode="segmented"
            compact
            label="Relationship view"
            value={viewMode}
            onValueChange={(v) =>
              v && updateState({ view: v as PlotRelationshipViewMode })
            }
            options={[
              { value: "scatter", label: "Scatter" },
              { value: "paired_lanes", label: "Paired lanes" },
            ]}
          />
        </Row>
      </Row>

      {/* Lag, fit toggle, partial exclusion, and context */}
      <Row
        justify="between"
        align="center"
        className="flex-wrap gap-2 border-y border-border/70 py-1.5 text-xs"
      >
        <Row gap="xs" align="center" className="flex-wrap">
          <span className="text-muted-foreground">Lag:</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={lag <= -MAX_LAG}
            aria-label="Decrease lag"
            onClick={() => updateState({ lag: Math.max(-MAX_LAG, lag - 1) })}
          >
            −
          </Button>
          <span className="min-w-10 text-center font-mono text-foreground-strong tabular-nums">
            {lag > 0 ? `+${lag}` : String(lag)}
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={lag >= MAX_LAG}
            aria-label="Increase lag"
            onClick={() => updateState({ lag: Math.min(MAX_LAG, lag + 1) })}
          >
            +
          </Button>
          {lag !== 0 ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => updateState({ lag: 0 })}
            >
              Reset lag
            </Button>
          ) : null}
          <span className="text-muted-foreground">
            {analysis.lagDescription}
          </span>
        </Row>

        <Row gap="xs" align="center" className="flex-wrap">
          <span className="text-muted-foreground">
            {context?.memberLabel ? `${context.memberLabel} · ` : ""}
            {dateBasis}
          </span>
          {hasPartialBuckets ? (
            <Button
              type="button"
              size="xs"
              variant={excludePartial ? "secondary" : "outline"}
              aria-pressed={excludePartial}
              onClick={() => updateState({ excludePartial: !excludePartial })}
            >
              {excludePartial ? "Partial excluded" : "Include partial"}
            </Button>
          ) : null}
          {viewMode === "scatter" ? (
            <Button
              type="button"
              size="xs"
              variant={showFit && canShowFit ? "secondary" : "outline"}
              disabled={!canShowFit}
              aria-pressed={showFit && canShowFit}
              title={
                canShowFit
                  ? "Overlay ordinary least-squares fit line"
                  : "Linear fit suppressed: needs at least 3 varying pairs"
              }
              onClick={() => updateState({ showFit: !showFit })}
            >
              {showFit && canShowFit ? "Hide OLS fit" : "Show OLS fit"}
            </Button>
          ) : null}
        </Row>
      </Row>

      {/* Statistics, coverage, and exclusion accounting */}
      <RelationshipStatsStrip
        analysis={analysis}
        xSeries={xSeries}
        ySeries={ySeries}
      />

      {/* Main graphic: Scatter or Paired time lanes */}
      {analysis.pairs.length === 0 ? (
        <EmptyState
          size="inline"
          description="No aligned buckets have finite observations for both series under the current lag and filter settings."
        >
          No paired observations
        </EmptyState>
      ) : viewMode === "scatter" && scatterOption ? (
        <div
          className="relative h-[260px] min-w-0 sm:h-(--plot-height)"
          style={{ ["--plot-height" as string]: `${height}px` }}
        >
          <EChart
            option={scatterOption}
            ariaLabel={`${seriesDisplayLabel(xSeries)} versus ${seriesDisplayLabel(ySeries)} scatter`}
            interactive
            onClick={handleScatterClick}
          />
        </div>
      ) : pairedLaneOptions ? (
        <Stack gap="xs">
          <div className="border-t border-border/60 pt-2">
            <Row gap="xs" align="center" className="mb-1 text-xs">
              <ChartSwatch color={xColor} />
              <span className="font-medium text-foreground-strong">
                {seriesDisplayLabel(xSeries)}
              </span>
              <span className="text-muted-foreground">
                ({plotUnitLabel(xSeries.unit)})
              </span>
            </Row>
            <div className="h-[116px]">
              <EChart
                option={pairedLaneOptions.x}
                ariaLabel={`${seriesDisplayLabel(xSeries)} paired lane`}
              />
            </div>
          </div>
          <div className="border-t border-border/60 pt-2">
            <Row gap="xs" align="center" className="mb-1 text-xs">
              <ChartSwatch color={yColor} />
              <span className="font-medium text-foreground-strong">
                {seriesDisplayLabel(ySeries)}
              </span>
              <span className="text-muted-foreground">
                ({plotUnitLabel(ySeries.unit)})
              </span>
            </Row>
            <div className="h-[132px]">
              <EChart
                option={pairedLaneOptions.y}
                ariaLabel={`${seriesDisplayLabel(ySeries)} paired lane`}
              />
            </div>
          </div>
        </Stack>
      ) : null}

      {/* Selected pair inspector (inspect a point to open both observations) */}
      {selectedPair ? (
        <SelectedPairInspector
          pair={selectedPair}
          xSeries={xSeries}
          ySeries={ySeries}
          transform={transform}
          onInspectPair={
            onInspectPair ? () => inspectSelectedPair(selectedPair) : undefined
          }
          onInspectSeries={onInspectSeries}
          onClear={() => setSelectedPairIndex(null)}
        />
      ) : null}

      {/* Methodological cautions (no significance badges or causal claims) */}
      {analysis.cautions.length > 0 ? (
        <ul className="space-y-1 text-xs text-muted-foreground">
          {analysis.cautions.map((caution) => (
            <li key={caution.code} className="flex items-start gap-1.5">
              <WarningIcon
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0 text-warning-ink"
              />
              <span>
                <span className="font-medium text-foreground">
                  {caution.label}:
                </span>{" "}
                {caution.detail}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {/* Marginal summaries on the exact included pairs */}
      <RelationshipMarginalsTable
        analysis={analysis}
        xSeries={xSeries}
        ySeries={ySeries}
        xColor={xColor}
        yColor={yColor}
        transform={transform}
      />
    </Stack>
  );
}
