import {
  PLOT_METRIC_BY_ID,
  type PlotBucket,
  type PlotQueryOutput,
  type PlotSeriesOut,
  type PlotSeriesRequest,
  type PlotUnit,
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
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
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
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { MAX_RELATIONSHIP_LAG } from "./explore-search";
import {
  canInspectPlotSeries,
  describeEvidenceTimeBasis,
  findRequestFiltersForSeries,
} from "./plot-evidence-inspector-model";
import {
  formatPlotAxisTick,
  formatPlotValue,
  plotUnitLabel,
} from "./plot-format";
import { seriesDisplayLabel } from "./plot-legend";
import type { PlotSeriesStyle } from "./plot-options";
import { isolatedReadingMarks } from "./plot-scale";
import {
  analyzeRelationship,
  isSeriesObservationPartial,
  type RelationshipAnalysis,
  type RelationshipPair,
  type RelationshipTransform,
} from "./plot-statistics";

type PlotRelationshipViewMode = "scatter" | "paired_lanes";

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
  onChooseMember?: (member: string, requestIds: readonly string[]) => void;
  /** Optional display label for the resolved joint member (or default signed-in member). */
  memberLabel?: string;
  /** Optional display labels keyed by `LedgerPartyShortcode` for member-scoped series requests. */
  memberLabels?: Readonly<Record<string, string>>;
  /** Optional default member shortcode when a member-scoped request omits `filters.member`. */
  defaultMember?: string;
  /** Optional explicit date-basis label override. */
  dateBasis?: string;
  /** Effective `PlotSeriesRequest`s for the plotted query, used to verify joint member scope and date basis. */
  requests?: readonly PlotSeriesRequest[];
}

interface RelationshipScopeResolution {
  ok: boolean;
  blockedReason: string | null;
  xMember: string | null | undefined;
  yMember: string | null | undefined;
  memberLabel: string;
  xDateBasis: string;
  yDateBasis: string;
  dateBasisLabel: string;
  dateBasisNote: string | null;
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

interface PlotRelationshipViewProps {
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

function isMemberScopedMetric(metric: PlotSeriesOut["metric"]): boolean {
  const descriptor = PLOT_METRIC_BY_ID.get(metric);
  if (descriptor) return descriptor.supportedFilters.includes("member");
  return metric.startsWith("health.") || metric.startsWith("coaching.");
}

function resolveSeriesMember(
  series: PlotSeriesOut,
  context?: PlotRelationshipContext,
): { scoped: boolean; id: string | null; label: string } {
  if (!isMemberScopedMetric(series.metric)) {
    return { scoped: false, id: null, label: "Household" };
  }
  const requestFilters = findRequestFiltersForSeries(
    context?.requests,
    series.requestId,
  );
  const explicit = requestFilters?.member;
  if (explicit) {
    const label =
      context?.memberLabels?.[explicit] ??
      (explicit === context?.defaultMember
        ? context?.memberLabel
        : undefined) ??
      explicit;
    return { scoped: true, id: explicit, label };
  }
  if (context?.defaultMember) {
    const label =
      context.memberLabels?.[context.defaultMember] ??
      context.memberLabel ??
      context.defaultMember;
    return { scoped: true, id: context.defaultMember, label };
  }
  return {
    scoped: true,
    id: null,
    label: context?.memberLabel ?? "Default member",
  };
}

/**
 * Resolve and validate joint member identity and date basis for a relationship
 * pair before running statistical analysis. Fails closed when two member-scoped
 * series target different (or unverified) members.
 */
export function resolveRelationshipScope(opts: {
  xSeries: PlotSeriesOut;
  ySeries: PlotSeriesOut;
  granularity: PlotQueryOutput["granularity"];
  context?: PlotRelationshipContext;
}): RelationshipScopeResolution {
  const { xSeries, ySeries, granularity, context } = opts;
  const xMem = resolveSeriesMember(xSeries, context);
  const yMem = resolveSeriesMember(ySeries, context);

  const xDateBasis = describeEvidenceTimeBasis(
    xSeries.metric,
    xSeries.drill,
  ).label;
  const yDateBasis = describeEvidenceTimeBasis(
    ySeries.metric,
    ySeries.drill,
  ).label;
  const bucketBasis = defaultDateBasisLabel(granularity);
  const dateBasisLabel =
    context?.dateBasis ??
    (xDateBasis === yDateBasis
      ? `${bucketBasis} · ${xDateBasis}`
      : `${bucketBasis} (${xDateBasis} ↔ ${yDateBasis})`);
  const dateBasisNote =
    context?.dateBasis || xDateBasis === yDateBasis
      ? null
      : `Aligned by ${bucketBasis.toLowerCase()}: ${seriesDisplayLabel(xSeries)} uses ${xDateBasis.toLowerCase()}, ${seriesDisplayLabel(ySeries)} uses ${yDateBasis.toLowerCase()}.`;

  if (xMem.scoped && yMem.scoped) {
    if (xMem.id !== yMem.id) {
      const blockedReason =
        xMem.id && yMem.id
          ? `Cannot pair observations from different members (${xMem.label} vs ${yMem.label}). Filter both series to the same member to compare them.`
          : `Cannot verify that ${seriesDisplayLabel(xSeries)} (${xMem.label}) and ${seriesDisplayLabel(ySeries)} (${yMem.label}) belong to the same member. Filter both series to the same member explicitly.`;
      return {
        ok: false,
        blockedReason,
        xMember: xMem.id,
        yMember: yMem.id,
        memberLabel: `${xMem.label} vs ${yMem.label}`,
        xDateBasis,
        yDateBasis,
        dateBasisLabel,
        dateBasisNote,
      };
    }
    return {
      ok: true,
      blockedReason: null,
      xMember: xMem.id,
      yMember: yMem.id,
      memberLabel: xMem.label,
      xDateBasis,
      yDateBasis,
      dateBasisLabel,
      dateBasisNote,
    };
  }

  if (xMem.scoped) {
    return {
      ok: true,
      blockedReason: null,
      xMember: xMem.id,
      yMember: undefined,
      memberLabel: `${xMem.label} (${xSeries.label}) · Household (${ySeries.label})`,
      xDateBasis,
      yDateBasis,
      dateBasisLabel,
      dateBasisNote,
    };
  }

  if (yMem.scoped) {
    return {
      ok: true,
      blockedReason: null,
      xMember: undefined,
      yMember: yMem.id,
      memberLabel: `Household (${xSeries.label}) · ${yMem.label} (${ySeries.label})`,
      xDateBasis,
      yDateBasis,
      dateBasisLabel,
      dateBasisNote,
    };
  }

  return {
    ok: true,
    blockedReason: null,
    xMember: undefined,
    yMember: undefined,
    memberLabel: context?.memberLabel ?? "Household",
    xDateBasis,
    yDateBasis,
    dateBasisLabel,
    dateBasisNote,
  };
}

/** Pick default pair: prefer observed sleep + scale weight for the same member when available. */
function resolveDefaultRelationshipPair(
  plotted: readonly PlotSeriesOut[],
  requestedXId?: string,
  requestedYId?: string,
  context?: PlotRelationshipContext,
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
  if (!explicitX && !explicitY) {
    const sleepCandidates = plotted.filter(
      (s) => s.metric === "health.sleep_duration",
    );
    const weightCandidates = plotted.filter(
      (s) => s.metric === "coaching.scale_weight",
    );
    for (const sleep of sleepCandidates) {
      const sleepMem = resolveSeriesMember(sleep, context);
      const matchingWeight = weightCandidates.find(
        (w) => resolveSeriesMember(w, context).id === sleepMem.id,
      );
      if (matchingWeight) {
        return { xSeries: sleep, ySeries: matchingWeight };
      }
    }
    if (sleepCandidates[0] && weightCandidates[0]) {
      return { xSeries: sleepCandidates[0], ySeries: weightCandidates[0] };
    }
  }
  const xSeries = explicitX ?? plotted[0]!;
  const ySeries =
    explicitY && explicitY.id !== xSeries.id
      ? explicitY
      : (plotted.find((s) => s.id !== xSeries.id) ?? plotted[1]!);
  return { xSeries, ySeries };
}

function formatSignedNumber(value: number, decimals = 2): string {
  const formatted = formatCount(Math.abs(value), decimals);
  const isZero = Number.isFinite(value) && !/[1-9]/.test(formatted);
  const sign = isZero ? "" : value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}${formatted}`;
}

function formatRelationshipValue(
  value: number,
  unit: PlotUnit,
  transform: RelationshipTransform,
): string {
  if (transform === "levels") {
    return formatPlotValue(value, unit);
  }
  const formatted = formatPlotValue(Math.abs(value), unit);
  const isZero = Number.isFinite(value) && !/[1-9]/.test(formatted);
  const sign = isZero ? "" : value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}${formatted}`;
}

/**
 * Multiplicative factor converting a raw series value into the display unit
 * named by `plotUnitLabel(unit)` (e.g. `currency_cents` -> `$` is `1 / 100`).
 */
export function plotUnitDisplayFactor(unit: PlotUnit): number {
  switch (unit) {
    case "currency_cents":
      return 1 / 100;
    case "usd":
    case "count":
    case "days":
    case "hours":
    case "minutes":
    case "kcal":
    case "pounds":
    case "kilograms":
    case "grams":
    case "bpm":
    case "ms":
    case "steps":
    case "percent":
    case "bmi":
    case "kilowatt_hours":
    case "therms":
    case "gallons":
    case "points":
      return 1;
  }
}

export function formatSlopeInUnits(
  slope: number,
  xUnit: PlotUnit,
  yUnit: PlotUnit,
): string {
  const scaledSlope =
    (slope * plotUnitDisplayFactor(yUnit)) / plotUnitDisplayFactor(xUnit);
  const abs = Math.abs(scaledSlope);
  const decimals = abs > 0 && abs < 0.01 ? 4 : 2;
  const yText = plotUnitLabel(yUnit);
  const xText = plotUnitLabel(xUnit);
  return `${formatSignedNumber(scaledSlope, decimals)} ${yText} per ${xText}`;
}

function defaultDateBasisLabel(
  granularity: PlotQueryOutput["granularity"],
): string {
  if (granularity === "day") return "Household day";
  if (granularity === "week") return "Household week";
  return "Household month";
}

export function buildRelationshipScatterOption(opts: {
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

interface PairedLaneSlot {
  xBucketIndex: number;
  yBucketIndex: number;
  xBucket: PlotBucket;
  yBucket: PlotBucket;
  xValue: number | null;
  yValue: number | null;
  pairIndex: number | null;
  pair: RelationshipPair | null;
}

/**
 * Preserve the complete aligned time spine for paired lanes, placing `null`
 * at every bucket in the aligned lag window that was excluded or missing so
 * missing intervals never collapse into adjacent connected points.
 */
export function buildPairedLaneSpine(
  buckets: readonly PlotBucket[],
  analysis: RelationshipAnalysis,
  lag: number,
): PairedLaneSlot[] {
  const roundedLag = Math.trunc(lag);
  const byXIndex = new Map<
    number,
    { pair: RelationshipPair; pairIndex: number }
  >();
  analysis.pairs.forEach((pair, pairIndex) => {
    byXIndex.set(pair.xBucketIndex, { pair, pairIndex });
  });

  const spine: PairedLaneSlot[] = [];
  for (let xIdx = 0; xIdx < buckets.length; xIdx++) {
    const yIdx = xIdx + roundedLag;
    if (yIdx < 0 || yIdx >= buckets.length) continue;
    const match = byXIndex.get(xIdx);
    spine.push({
      xBucketIndex: xIdx,
      yBucketIndex: yIdx,
      xBucket: buckets[xIdx]!,
      yBucket: buckets[yIdx]!,
      xValue: match ? match.pair.x : null,
      yValue: match ? match.pair.y : null,
      pairIndex: match ? match.pairIndex : null,
      pair: match ? match.pair : null,
    });
  }
  return spine;
}

export function buildPairedLaneOption(opts: {
  spine: readonly PairedLaneSlot[];
  series: PlotSeriesOut;
  which: "x" | "y";
  transform: RelationshipTransform;
  tokens: ChartTokens;
  color: string;
  showXAxisLabel: boolean;
}): EChartsCoreOption {
  const { spine, series, which, transform, tokens, color } = opts;
  const base = orchardBaseOption(tokens);
  const axis = orchardAxisStyle(tokens);
  const labels = spine.map((slot) =>
    which === "x" ? slot.xBucket.label : slot.yBucket.label,
  );
  const rawValues = spine.map((slot) =>
    which === "x" ? slot.xValue : slot.yValue,
  );
  const values = rawValues.map((value, i) =>
    value === null ? null : { value, pairIndex: spine[i]?.pairIndex ?? null },
  );
  return {
    ...base,
    grid: {
      left: 58,
      right: 18,
      top: 10,
      bottom: opts.showXAxisLabel ? 26 : 16,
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
        const slot = spine[idx];
        if (!slot) return "";
        const bucket = which === "x" ? slot.xBucket : slot.yBucket;
        const value = which === "x" ? slot.xValue : slot.yValue;
        return tooltipRowsHtml(
          bucket.label,
          [
            {
              label: `${seriesDisplayLabel(series)} (${plotUnitLabel(series.unit)})`,
              value:
                value === null
                  ? "No paired observation"
                  : formatRelationshipValue(value, series.unit, transform),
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
        connectNulls: false,
        showSymbol: false,
        markPoint: isolatedReadingMarks(rawValues, color, {
          haloColor: tokens.card,
          symbolSize: 7,
          z: 10,
        }),
        symbol: "circle",
        symbolSize: 7,
        lineStyle: { color, width: 2 },
        itemStyle: { color, borderColor: tokens.card, borderWidth: 2 },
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
  transform,
}: {
  analysis: RelationshipAnalysis;
  xSeries: PlotSeriesOut;
  ySeries: PlotSeriesOut;
  transform: RelationshipTransform;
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
                {formatRelationshipValue(
                  analysis.ols.intercept,
                  ySeries.unit,
                  transform,
                )}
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
        {onInspectSeries && canInspectPlotSeries(xSeries) ? (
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
        {onInspectSeries && canInspectPlotSeries(ySeries) ? (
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

function RelationshipPairList({
  pairs,
  xSeries,
  ySeries,
  transform,
  selectedPairIndex,
  onSelectPair,
}: {
  pairs: readonly RelationshipPair[];
  xSeries: PlotSeriesOut;
  ySeries: PlotSeriesOut;
  transform: RelationshipTransform;
  selectedPairIndex: number | null;
  onSelectPair: (index: number | null) => void;
}) {
  if (pairs.length === 0) return null;
  return (
    <section aria-label="Paired observations list">
      <div className="rounded-well border border-hairline">
        <StaticTable
          maxHeightClassName="max-h-48"
          rows={pairs}
          rowKey={(pair) => `${pair.xBucket.key}:${pair.yBucket.key}`}
          rowClassName={(_, pairIndex) =>
            selectedPairIndex === pairIndex ? "bg-well/70" : undefined
          }
          columns={
            [
              {
                id: "period",
                header: `Paired observations (${formatCount(pairs.length)})`,
                cellClassName: "text-xs",
                cell: (pair, pairIndex) => {
                  const isSelected = selectedPairIndex === pairIndex;
                  const periodLabel =
                    pair.xBucket.key === pair.yBucket.key
                      ? pair.xBucket.label
                      : `${pair.xBucket.label} → ${pair.yBucket.label}`;
                  return (
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() =>
                        onSelectPair(isSelected ? null : pairIndex)
                      }
                      onKeyDown={(event) => {
                        if (
                          event.key !== "ArrowDown" &&
                          event.key !== "ArrowUp"
                        ) {
                          return;
                        }
                        const row = event.currentTarget.closest("tr");
                        const sibling =
                          event.key === "ArrowDown"
                            ? row?.nextElementSibling
                            : row?.previousElementSibling;
                        const nextButton = sibling?.querySelector("button");
                        if (nextButton instanceof HTMLButtonElement) {
                          event.preventDefault();
                          nextButton.focus();
                        }
                      }}
                      className="inline-flex items-center gap-1.5 rounded-sm text-left font-mono text-foreground-strong tabular-nums underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    >
                      <span>{periodLabel}</span>
                      {pair.isOutlier ? (
                        <Badge variant="warning" size="xs">
                          Outlier
                        </Badge>
                      ) : null}
                    </button>
                  );
                },
              },
              {
                id: "x",
                header: seriesDisplayLabel(xSeries),
                unit: plotUnitLabel(xSeries.unit),
                numeric: true,
                cellClassName: "text-xs",
                cell: (pair) =>
                  formatRelationshipValue(pair.x, xSeries.unit, transform),
              },
              {
                id: "y",
                header: seriesDisplayLabel(ySeries),
                unit: plotUnitLabel(ySeries.unit),
                numeric: true,
                cellClassName: "text-xs",
                cell: (pair) =>
                  formatRelationshipValue(pair.y, ySeries.unit, transform),
              },
            ] satisfies StaticTableColumn<RelationshipPair>[]
          }
        />
      </div>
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
  const marginalRows = [
    { series: xSeries, summary: analysis.xSummary, color: xColor },
    { series: ySeries, summary: analysis.ySummary, color: yColor },
  ];
  return (
    <div className="overflow-auto rounded-well border border-hairline">
      <StaticTable
        rows={marginalRows}
        rowKey={({ series: s }) => s.id}
        columns={
          [
            {
              id: "series",
              header: "Included-pair marginals",
              cellClassName: "text-xs",
              cell: ({ series: s, color }) => (
                <span className="inline-flex items-center gap-1.5">
                  <ChartSwatch color={color} />
                  <span>{seriesDisplayLabel(s)}</span>
                </span>
              ),
            },
            {
              id: "n",
              header: "n",
              numeric: true,
              cellClassName: "text-xs",
              cell: ({ summary }) => formatCount(summary.n),
            },
            {
              id: "min",
              header: "Min",
              numeric: true,
              cellClassName: "text-xs",
              cell: ({ series: s, summary }) =>
                formatRelationshipValue(summary.min, s.unit, transform),
            },
            {
              id: "median",
              header: "Median",
              numeric: true,
              cellClassName: "text-xs",
              cell: ({ series: s, summary }) =>
                formatRelationshipValue(summary.median, s.unit, transform),
            },
            {
              id: "mean",
              header: "Mean",
              numeric: true,
              cellClassName: "text-xs",
              cell: ({ series: s, summary }) =>
                formatRelationshipValue(summary.mean, s.unit, transform),
            },
            {
              id: "max",
              header: "Max",
              numeric: true,
              cellClassName: "text-xs",
              cell: ({ series: s, summary }) =>
                formatRelationshipValue(summary.max, s.unit, transform),
            },
          ] satisfies StaticTableColumn<(typeof marginalRows)[number]>[]
        }
      />
    </div>
  );
}

function findRelationshipPairIndex(
  pairs: readonly RelationshipPair[] | undefined,
  selectedKey: string | null,
  pairKey: (pair: RelationshipPair) => string,
) {
  if (selectedKey === null) return null;
  const index = pairs?.findIndex((pair) => pairKey(pair) === selectedKey) ?? -1;
  return index < 0 ? null : index;
}

function relationshipOptions(state: PlotRelationshipState) {
  const lag = Math.max(
    -MAX_RELATIONSHIP_LAG,
    Math.min(MAX_RELATIONSHIP_LAG, Math.trunc(state.lag ?? 0)),
  );
  const transform: RelationshipTransform = state.transform ?? "levels";
  const showFit = state.showFit ?? false;
  const excludePartial = state.excludePartial ?? true;
  const viewMode: PlotRelationshipViewMode = state.view ?? "scatter";
  return { lag, transform, showFit, excludePartial, viewMode };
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
  const [selectedPairKey, setSelectedPairKey] = useState<string | null>(null);

  const state: PlotRelationshipState = value ?? internal;
  const updateState = (patch: Partial<PlotRelationshipState>) => {
    const next = { ...state, ...patch };
    if (onChange) onChange(next);
    else setInternal(next);
    setSelectedPairKey(null);
  };

  const { xSeries, ySeries } = useMemo(
    () =>
      resolveDefaultRelationshipPair(
        plotted,
        state.xSeriesId,
        state.ySeriesId,
        context,
      ),
    [context, plotted, state.xSeriesId, state.ySeriesId],
  );

  const { lag, transform, showFit, excludePartial, viewMode } =
    relationshipOptions(state);

  const scope = useMemo(() => {
    if (!xSeries || !ySeries) return null;
    return resolveRelationshipScope({
      xSeries,
      ySeries,
      granularity: data.granularity,
      context,
    });
  }, [context, data.granularity, xSeries, ySeries]);

  const analysis = useMemo(() => {
    if (!xSeries || !ySeries || !scope) return null;
    return analyzeRelationship({
      buckets: data.buckets,
      granularity: data.granularity,
      dateFrom: data.dateFrom,
      dateTo: data.dateTo,
      xMember: scope.xMember,
      yMember: scope.yMember,
      xSeries,
      ySeries,
      lag,
      transform,
      excludePartial,
    });
  }, [
    data.buckets,
    data.dateFrom,
    data.dateTo,
    data.granularity,
    excludePartial,
    lag,
    scope,
    transform,
    xSeries,
    ySeries,
  ]);

  const selectionScope = JSON.stringify([
    xSeries?.id,
    ySeries?.id,
    xSeries?.metric,
    ySeries?.metric,
    xSeries?.drill,
    ySeries?.drill,
    scope?.xMember,
    scope?.yMember,
    data.granularity,
    lag,
    transform,
  ]);
  const pairKey = (pair: RelationshipPair) =>
    JSON.stringify([
      selectionScope,
      pair.xBucket.start,
      pair.xBucket.end,
      pair.yBucket.start,
      pair.yBucket.end,
    ]);
  const selectedPairIndex = findRelationshipPairIndex(
    analysis?.pairs,
    selectedPairKey,
    pairKey,
  );
  const selectPair = (index: number | null) => {
    const pair = index === null ? undefined : analysis?.pairs[index];
    const next = pair ? pairKey(pair) : null;
    setSelectedPairKey((current) => (current === next ? null : next));
  };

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

  const pairedLaneSpine = useMemo(() => {
    if (!analysis || viewMode !== "paired_lanes") return null;
    return buildPairedLaneSpine(data.buckets, analysis, lag);
  }, [analysis, data.buckets, lag, viewMode]);

  const pairedLaneOptions = useMemo(() => {
    if (
      !pairedLaneSpine ||
      !xSeries ||
      !ySeries ||
      viewMode !== "paired_lanes"
    ) {
      return null;
    }
    return {
      x: buildPairedLaneOption({
        spine: pairedLaneSpine,
        series: xSeries,
        which: "x",
        transform,
        tokens,
        color: xColor,
        showXAxisLabel: false,
      }),
      y: buildPairedLaneOption({
        spine: pairedLaneSpine,
        series: ySeries,
        which: "y",
        transform,
        tokens,
        color: yColor,
        showXAxisLabel: true,
      }),
    };
  }, [
    pairedLaneSpine,
    tokens,
    transform,
    viewMode,
    xColor,
    xSeries,
    yColor,
    ySeries,
  ]);

  if (!xSeries || !ySeries || !scope || !analysis) {
    return (
      <EmptyState
        size="inline"
        description="Add a second measure to compare two series together."
      >
        Relationship mode needs two series
      </EmptyState>
    );
  }

  const partialWindow = { dateFrom: data.dateFrom, dateTo: data.dateTo };
  const hasPartialBuckets = data.buckets.some(
    (b, idx) =>
      isSeriesObservationPartial(xSeries, b, idx, partialWindow) ||
      isSeriesObservationPartial(ySeries, b, idx, partialWindow),
  );
  const selectedPair = analysis.pairs[selectedPairIndex ?? -1] ?? null;
  const canShowFit = scope.ok && analysis.ols !== null;
  const dateBasis = scope.dateBasisLabel;
  const handleScatterClick = (event: EChartClickEvent) => {
    const datum =
      typeof event.data === "object" && event.data !== null
        ? (event.data as { pairIndex?: unknown })
        : null;
    const idx =
      typeof datum?.pairIndex === "number" ? datum.pairIndex : event.dataIndex;
    if (typeof idx !== "number" || !analysis.pairs[idx]) return;
    selectPair(idx);
  };

  const handlePairedLaneClick = (event: EChartClickEvent) => {
    const datum =
      typeof event.data === "object" && event.data !== null
        ? (event.data as { pairIndex?: unknown })
        : null;
    const idx =
      typeof datum?.pairIndex === "number"
        ? datum.pairIndex
        : typeof event.dataIndex === "number"
          ? (pairedLaneSpine?.[event.dataIndex]?.pairIndex ?? null)
          : null;
    if (typeof idx !== "number" || !analysis.pairs[idx]) return;
    selectPair(idx);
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
              updateState({
                xSeriesId: ySeries.id,
                ySeriesId: xSeries.id,
                lag: lag === 0 ? 0 : -lag,
              })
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
          <SleepAlignment
            x={xSeries}
            y={ySeries}
            granularity={data.granularity}
            lag={lag}
            onChange={(lag) => updateState({ lag })}
          />
          <span className="text-muted-foreground">Lag:</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={lag <= -MAX_RELATIONSHIP_LAG}
            aria-label="Decrease lag"
            onClick={() =>
              updateState({ lag: Math.max(-MAX_RELATIONSHIP_LAG, lag - 1) })
            }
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
            disabled={lag >= MAX_RELATIONSHIP_LAG}
            aria-label="Increase lag"
            onClick={() =>
              updateState({ lag: Math.min(MAX_RELATIONSHIP_LAG, lag + 1) })
            }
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
            <PairMember
              x={xSeries}
              y={ySeries}
              context={context}
              label={scope.memberLabel}
              valid={scope.ok}
            />{" "}
            · {dateBasis}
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

      {scope.dateBasisNote && scope.ok ? (
        <p className="text-2xs text-muted-foreground">{scope.dateBasisNote}</p>
      ) : null}

      {!scope.ok ? (
        <EmptyState
          size="inline"
          description={
            scope.blockedReason ??
            "Select two series that belong to the same member."
          }
        >
          Mismatched member scope
        </EmptyState>
      ) : (
        <>
          {/* Statistics, coverage, and exclusion accounting */}
          <RelationshipStatsStrip
            analysis={analysis}
            xSeries={xSeries}
            ySeries={ySeries}
            transform={transform}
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
              {/* oxlint-disable-next-line cubby/require-chart-card -- relationship scatter lives inside the workbench panel with its paired observations table */}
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
                  {/* oxlint-disable-next-line cubby/require-chart-card -- synchronized paired-lane sub-panel inside relationship workbench */}
                  <EChart
                    option={pairedLaneOptions.x}
                    ariaLabel={`${seriesDisplayLabel(xSeries)} paired lane`}
                    interactive
                    onClick={handlePairedLaneClick}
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
                  {/* oxlint-disable-next-line cubby/require-chart-card -- synchronized paired-lane sub-panel inside relationship workbench */}
                  <EChart
                    option={pairedLaneOptions.y}
                    ariaLabel={`${seriesDisplayLabel(ySeries)} paired lane`}
                    interactive
                    onClick={handlePairedLaneClick}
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
                onInspectPair
                  ? () => inspectSelectedPair(selectedPair)
                  : undefined
              }
              onInspectSeries={onInspectSeries}
              onClear={() => setSelectedPairKey(null)}
            />
          ) : null}

          {/* Keyboard-accessible paired observations list */}
          <RelationshipPairList
            pairs={analysis.pairs}
            xSeries={xSeries}
            ySeries={ySeries}
            transform={transform}
            selectedPairIndex={selectedPairIndex}
            onSelectPair={selectPair}
          />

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
        </>
      )}
    </Stack>
  );
}

function SleepAlignment({
  x,
  y,
  granularity,
  lag,
  onChange,
}: {
  x: PlotSeriesOut;
  y: PlotSeriesOut;
  granularity: PlotQueryOutput["granularity"];
  lag: number;
  onChange: (lag: number) => void;
}) {
  const sleepOnX = x.metric === "health.sleep_duration";
  const sleepOnY = y.metric === "health.sleep_duration";
  const bedtimeLag = sleepOnX ? -1 : 1;
  return (
    granularity === "day" &&
    sleepOnX !== sleepOnY && (
      <Picker
        mode="segmented"
        compact
        label="Align sleep by"
        value={lag === 0 ? "wake" : lag === bedtimeLag ? "prior" : "custom"}
        options={[
          { value: "wake", label: "Wake date" },
          { value: "prior", label: "Day before waking" },
          ...(lag === 0 || lag === bedtimeLag
            ? []
            : [{ value: "custom", label: "Custom lag" }]),
        ]}
        onValueChange={(value) => {
          if (value === "wake" || value === "prior")
            onChange(value === "wake" ? 0 : bedtimeLag);
        }}
      />
    )
  );
}
function PairMember({
  x,
  y,
  context,
  label,
  valid,
}: {
  x: PlotSeriesOut;
  y: PlotSeriesOut;
  context?: PlotRelationshipContext;
  label: string;
  valid: boolean;
}) {
  const memberSeries = [x, y].filter((item) =>
    isMemberScopedMetric(item.metric),
  );
  const members = Object.entries(context?.memberLabels ?? {});
  return context?.onChooseMember &&
    members.length > 0 &&
    memberSeries.length > 0 ? (
    <Picker
      mode="choose"
      label="Pair member"
      options={members.map(([value, label]) => ({ value, label }))}
      value={
        valid ? (resolveSeriesMember(memberSeries[0]!, context).id ?? "") : ""
      }
      onValueChange={(value) => {
        if (value)
          context.onChooseMember?.(
            value,
            memberSeries.map((item) => item.requestId),
          );
      }}
    />
  ) : (
    label
  );
}
