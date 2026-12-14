import type { CoachingDailyStateOut } from "@cubby/schemas/coaching";
import type {
  LineCustomSvgLayer,
  LineCustomSvgLayerProps,
  LineSvgLayer,
} from "@nivo/line";
import { useMemo } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { nivoChartTheme, nivoMotion } from "~/lib/nivo-theme";
import { formatCount } from "~/lib/number-format";
import { ChartTooltip } from "~/ui/data-ink/chart-tooltip";
import {
  type ChartRowsDatum,
  ChartSwatch,
  NivoChartCard,
} from "~/ui/data-ink/nivo-chart-card";
import { ResponsiveLine } from "~/ui/data-ink/nivo-responsive";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";
import { EmptyState } from "~/ui/primitives/empty-state";

import {
  COMPLETENESS_LABELS,
  CONFIDENCE_LABELS,
  HOLD_REASON_LABELS,
  INTAKE_SOURCE_LABELS,
  WEIGHT_SOURCE_LABELS,
  type WeightUnit,
  formatKcal,
  formatSignedWeightDelta,
  formatWeight,
  kgToUnit,
} from "./coaching-model";

const TREND_COLOR = "var(--chart-1)";
const SCALE_COLOR = "var(--chart-4)";
const INTAKE_COLOR = "var(--chart-3)";
const BENCHMARK_COLOR = "var(--chart-5)";

export const WEIGHT_TREND_SERIES_ID = "Trend weight";
export const SCALE_WEIGHT_SERIES_ID = "Scale weight";
const IMPORTED_TREND_SERIES_ID = "Imported trend";

export const EXPENDITURE_SERIES_ID = "Adaptive expenditure";
export const LOGGED_INTAKE_SERIES_ID = "Logged intake";
const IMPORTED_EXPENDITURE_SERIES_ID = "Imported expenditure";

export interface CoachingChartSeries {
  id: string;
  color: string;
  data: Array<{ x: string; y: number | null }>;
}

/**
 * Evenly spaced date ticks across `[dates[0], dates[last]]` so adjacent labels
 * never collide on 14-day windows or side-by-side chart cards.
 */
export function selectSparseDateTicks(
  dates: readonly string[],
  maxTicks = 5,
): string[] {
  if (dates.length <= maxTicks || maxTicks <= 1) {
    return dates.length > 0 && maxTicks === 1 ? [dates[0]!] : [...dates];
  }
  const ticks: string[] = [];
  const lastIndex = dates.length - 1;
  for (let i = 0; i < maxTicks; i++) {
    const index = Math.round((i * lastIndex) / (maxTicks - 1));
    const date = dates[index];
    if (date && ticks[ticks.length - 1] !== date) {
      ticks.push(date);
    }
  }
  return ticks;
}

function paddedBounds(
  values: readonly number[],
  minSpan: number,
  padFraction = 0.12,
): { min: number; max: number } {
  if (values.length === 0) return { min: 0, max: minSpan };
  let min = values[0]!;
  let max = values[0]!;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = Math.max(minSpan, max - min);
  const pad = span * padFraction;
  return {
    min: Math.floor((min - pad) * 10) / 10,
    max: Math.ceil((max + pad) * 10) / 10,
  };
}

function isDefinedPosition(
  yValue: number | null,
  position: { x: number; y: number },
): boolean {
  return (
    yValue != null && Number.isFinite(position.x) && Number.isFinite(position.y)
  );
}

/**
 * Custom Nivo line layer that draws ONLY continuous smoothed trend lines (and
 * optional dashed benchmarks), leaving raw measurement series to render solely
 * as individual disconnected dots.
 */
export function createTrendLinesLayer({
  primarySeriesId,
  benchmarkSeriesId,
  dashedDates,
}: {
  primarySeriesId: string;
  benchmarkSeriesId: string;
  dashedDates?: ReadonlySet<string>;
}): LineCustomSvgLayer<CoachingChartSeries> {
  return function CoachingTrendLinesLayer({
    series,
    lineGenerator,
  }: LineCustomSvgLayerProps<CoachingChartSeries>) {
    const benchmarkSerie = series.find((s) => s.id === benchmarkSeriesId);
    const primarySerie = series.find((s) => s.id === primarySeriesId);

    const benchmarkRuns: Array<{
      startDate: string;
      points: Array<{ x: number; y: number }>;
    }> = [];
    if (benchmarkSerie) {
      let current: {
        startDate: string;
        points: Array<{ x: number; y: number }>;
      } | null = null;
      for (const datum of benchmarkSerie.data) {
        if (isDefinedPosition(datum.data.y, datum.position)) {
          if (!current) {
            current = {
              startDate: datum.data.x,
              points: [{ x: datum.position.x, y: datum.position.y }],
            };
          } else {
            current.points.push({ x: datum.position.x, y: datum.position.y });
          }
        } else if (current) {
          benchmarkRuns.push(current);
          current = null;
        }
      }
      if (current) benchmarkRuns.push(current);
    }

    const primaryDefined: Array<{
      date: string;
      x: number;
      y: number;
      dashed: boolean;
    }> = [];
    if (primarySerie) {
      for (const datum of primarySerie.data) {
        if (isDefinedPosition(datum.data.y, datum.position)) {
          primaryDefined.push({
            date: datum.data.x,
            x: datum.position.x,
            y: datum.position.y,
            dashed: dashedDates?.has(datum.data.x) ?? false,
          });
        }
      }
    }

    const primaryRuns: Array<{
      startDate: string;
      dashed: boolean;
      points: Array<{ x: number; y: number }>;
    }> = [];
    if (primaryDefined.length >= 2) {
      for (const point of primaryDefined) {
        const previous = primaryRuns[primaryRuns.length - 1];
        if (!previous) {
          primaryRuns.push({
            startDate: point.date,
            dashed: point.dashed,
            points: [{ x: point.x, y: point.y }],
          });
        } else if (previous.dashed === point.dashed) {
          previous.points.push({ x: point.x, y: point.y });
        } else {
          // Bridge from the last point of the prior run so solid↔dashed
          // transitions stay continuous without white gaps.
          const bridge = previous.points[previous.points.length - 1]!;
          primaryRuns.push({
            startDate: point.date,
            dashed: point.dashed,
            points: [bridge, { x: point.x, y: point.y }],
          });
        }
      }
    }

    return (
      <g aria-hidden="true">
        {benchmarkSerie &&
          benchmarkRuns.map((run) => {
            if (run.points.length === 1) {
              const pt = run.points[0]!;
              return (
                <circle
                  key={`bench-pt-${run.startDate}`}
                  cx={pt.x}
                  cy={pt.y}
                  r={3}
                  fill="var(--card)"
                  stroke={benchmarkSerie.color}
                  strokeWidth={1.75}
                />
              );
            }
            const d = lineGenerator(run.points);
            return d ? (
              <path
                key={`bench-run-${run.startDate}`}
                d={d}
                fill="none"
                stroke={benchmarkSerie.color}
                strokeWidth={1.75}
                strokeDasharray="4 3"
                strokeOpacity={0.8}
                strokeLinecap="round"
                strokeLinejoin="round"
                data-series={String(benchmarkSerie.id)}
              />
            ) : null;
          })}

        {primarySerie &&
          primaryDefined.length === 1 &&
          (() => {
            const pt = primaryDefined[0]!;
            return (
              <circle
                cx={pt.x}
                cy={pt.y}
                r={4.5}
                fill={pt.dashed ? "var(--card)" : primarySerie.color}
                stroke={primarySerie.color}
                strokeWidth={2}
                strokeDasharray={pt.dashed ? "2 1.5" : undefined}
                data-series={String(primarySerie.id)}
              />
            );
          })()}

        {primarySerie &&
          primaryRuns.map((run) => {
            if (run.points.length < 2) return null;
            const d = lineGenerator(run.points);
            return d ? (
              <path
                key={`primary-run-${run.startDate}-${run.dashed ? "paused" : "active"}`}
                d={d}
                fill="none"
                stroke={primarySerie.color}
                strokeWidth={2.5}
                strokeDasharray={run.dashed ? "5 4" : undefined}
                strokeOpacity={run.dashed ? 0.78 : 1}
                strokeLinecap="round"
                strokeLinejoin="round"
                data-series={String(primarySerie.id)}
                data-segment={run.dashed ? "paused" : "active"}
              />
            ) : null;
          })}
      </g>
    );
  };
}

/**
 * Custom Nivo point layer that renders every individual measurement dot
 * (including isolated single days) with a crisp halo, plus hover highlight
 * rings for the active slice on trend lines.
 */
export function createMeasurementDotsLayer({
  dotSeriesId,
}: {
  dotSeriesId: string;
}): LineCustomSvgLayer<CoachingChartSeries> {
  return function CoachingMeasurementDotsLayer({
    points,
    currentSlice,
  }: LineCustomSvgLayerProps<CoachingChartSeries>) {
    const activePointIds = new Set(
      currentSlice?.points.map((point) => point.id) ?? [],
    );

    const activeLinePoints = points.filter(
      (point) =>
        point.seriesId !== dotSeriesId &&
        activePointIds.has(point.id) &&
        point.data.y != null &&
        Number.isFinite(point.x) &&
        Number.isFinite(point.y),
    );

    const measurementPoints = points.filter(
      (point) =>
        point.seriesId === dotSeriesId &&
        point.data.y != null &&
        Number.isFinite(point.x) &&
        Number.isFinite(point.y),
    );

    return (
      <g aria-hidden="true">
        {activeLinePoints.map((point) => (
          <circle
            key={`hover-${point.id}`}
            cx={point.x}
            cy={point.y}
            r={4.5}
            fill="var(--card)"
            stroke={point.seriesColor}
            strokeWidth={2.25}
          />
        ))}
        {measurementPoints.map((point) => {
          const active = activePointIds.has(point.id);
          return (
            <circle
              key={point.id}
              cx={point.x}
              cy={point.y}
              r={active ? 5.25 : 4}
              fill={point.seriesColor}
              stroke="var(--card)"
              strokeWidth={active ? 2 : 1.75}
              data-series={String(point.seriesId)}
              data-measurement-dot="true"
            />
          );
        })}
      </g>
    );
  };
}

function LineSwatch({
  color,
  dashed = false,
}: {
  color: string;
  dashed?: boolean;
}) {
  if (dashed) {
    return (
      <span
        aria-hidden="true"
        className="inline-block h-0 w-3.5 shrink-0 border-t-2 border-dashed"
        style={{ borderColor: color }}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="inline-block h-0.5 w-3.5 shrink-0 rounded-full"
      style={{ backgroundColor: color }}
    />
  );
}

export function WeightTrendChart({
  series,
  unit,
  targetWeightKg,
}: {
  series: readonly CoachingDailyStateOut[];
  unit: WeightUnit;
  targetWeightKg: number | null;
}) {
  const {
    lineData,
    rows,
    xTicks,
    yBounds,
    hasBenchmark,
    weighInCount,
    hasAnyWeight,
  } = useMemo(() => {
    const dates = series.map((d) => d.date);
    const trendPoints: Array<{ x: string; y: number | null }> = [];
    const scalePoints: Array<{ x: string; y: number | null }> = [];
    const benchmarkPoints: Array<{ x: string; y: number | null }> = [];
    const numericValues: number[] = [];

    let hasBench = false;
    let weighIns = 0;

    for (const day of series) {
      const trend =
        day.trendWeightKg != null
          ? Math.round(kgToUnit(day.trendWeightKg, unit) * 100) / 100
          : null;
      const scale =
        day.scaleWeightKg != null
          ? Math.round(kgToUnit(day.scaleWeightKg, unit) * 100) / 100
          : null;
      const bench =
        day.benchmarks?.trendWeightKg != null
          ? Math.round(kgToUnit(day.benchmarks.trendWeightKg, unit) * 100) / 100
          : null;

      if (trend != null) numericValues.push(trend);
      if (scale != null) {
        numericValues.push(scale);
        weighIns++;
      }
      if (bench != null) {
        numericValues.push(bench);
        hasBench = true;
      }

      trendPoints.push({ x: day.date, y: trend });
      scalePoints.push({ x: day.date, y: scale });
      benchmarkPoints.push({ x: day.date, y: bench });
    }

    if (targetWeightKg != null && numericValues.length > 0) {
      numericValues.push(kgToUnit(targetWeightKg, unit));
    }

    const builtSeries: CoachingChartSeries[] = [
      ...(hasBench
        ? [
            {
              id: IMPORTED_TREND_SERIES_ID,
              color: BENCHMARK_COLOR,
              data: benchmarkPoints,
            },
          ]
        : []),
      {
        id: SCALE_WEIGHT_SERIES_ID,
        color: SCALE_COLOR,
        data: scalePoints,
      },
      {
        id: WEIGHT_TREND_SERIES_ID,
        color: TREND_COLOR,
        data: trendPoints,
      },
    ];

    const tableRows: ChartRowsDatum[] = [...series]
      .reverse()
      .filter(
        (day) =>
          day.trendWeightKg != null ||
          day.scaleWeightKg != null ||
          day.benchmarks?.trendWeightKg != null,
      )
      .map((day) => {
        const parts: string[] = [];
        if (day.scaleWeightKg != null) {
          const src = day.weightSource
            ? WEIGHT_SOURCE_LABELS[day.weightSource]
            : null;
          parts.push(
            `Scale ${formatWeight(day.scaleWeightKg, unit, 1)}${src ? ` (${src})` : ""}`,
          );
        } else {
          parts.push("No weigh-in");
        }
        if (day.benchmarks?.trendWeightKg != null) {
          const delta =
            day.trendWeightKg != null
              ? formatSignedWeightDelta(
                  day.trendWeightKg - day.benchmarks.trendWeightKg,
                  unit,
                  2,
                )
              : null;
          parts.push(
            `Imported ${formatWeight(day.benchmarks.trendWeightKg, unit, 1)}${delta ? ` (Δ ${delta})` : ""}`,
          );
        }
        const primaryKg =
          day.trendWeightKg ??
          day.scaleWeightKg ??
          day.benchmarks?.trendWeightKg ??
          0;
        return {
          key: day.date,
          label: formatCalendarDay(day.date, "dateShort"),
          value: Math.round(kgToUnit(primaryKg, unit) * 100) / 100,
          color: day.trendWeightKg != null ? TREND_COLOR : SCALE_COLOR,
          detail: parts.join(" · "),
        };
      });

    return {
      lineData: builtSeries,
      rows: tableRows,
      xTicks: selectSparseDateTicks(dates, 5),
      yBounds: paddedBounds(numericValues, unit === "lb" ? 4 : 2),
      hasBenchmark: hasBench,
      weighInCount: weighIns,
      hasAnyWeight: numericValues.length > 0,
    };
  }, [series, targetWeightKg, unit]);

  const layers = useMemo<readonly LineSvgLayer<CoachingChartSeries>[]>(
    () => [
      "grid",
      "markers",
      "axes",
      "crosshair",
      createTrendLinesLayer({
        primarySeriesId: WEIGHT_TREND_SERIES_ID,
        benchmarkSeriesId: IMPORTED_TREND_SERIES_ID,
      }),
      createMeasurementDotsLayer({
        dotSeriesId: SCALE_WEIGHT_SERIES_ID,
      }),
      "slices",
      "mesh",
      "legends",
    ],
    [],
  );

  const targetInUnit =
    targetWeightKg != null ? kgToUnit(targetWeightKg, unit) : null;

  const meta = !hasAnyWeight
    ? "No scale weigh-ins in this window"
    : weighInCount > 0
      ? `${formatCount(weighInCount)} scale ${weighInCount === 1 ? "weigh-in" : "weigh-ins"} · Smoothed daily trend`
      : "No new weigh-ins in window · Carried trend";

  return (
    <NivoChartCard
      title="Weight trend"
      meta={meta}
      rows={rows}
      rowsLabel="Daily weight trend and scale weigh-ins"
      formatValue={(value) => `${formatCount(value, 1)} ${unit}`}
      total={null}
      legend={
        hasAnyWeight ? (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <LineSwatch color={TREND_COLOR} />
              Trend weight
            </span>
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch
                color={SCALE_COLOR}
                className="size-2 rounded-full"
              />
              Scale weigh-in
            </span>
            {hasBenchmark && (
              <span className="inline-flex items-center gap-1.5">
                <LineSwatch color={BENCHMARK_COLOR} dashed />
                Imported benchmark
              </span>
            )}
            {targetInUnit != null && (
              <span className="font-mono tabular-nums">
                Target {formatWeight(targetWeightKg, unit, 1)}
              </span>
            )}
          </p>
        ) : null
      }
    >
      {!hasAnyWeight ? (
        <EmptyState
          size="page"
          icon={WeightIcon}
          description="Scale readings sync from Apple Health or historical imports. Missing days stay blank."
          className="min-h-56 justify-center"
        >
          No weight readings in this window
        </EmptyState>
      ) : (
        <div className="h-[260px]">
          <ResponsiveLine
            {...nivoMotion}
            data={lineData}
            curve="monotoneX"
            layers={layers}
            margin={{ top: 16, right: 28, bottom: 34, left: 52 }}
            xScale={{ type: "point" }}
            yScale={{
              type: "linear",
              min: yBounds.min,
              max: yBounds.max,
              stacked: false,
            }}
            colors={(datum) => datum.color}
            enablePoints={false}
            enableGridX={false}
            enableGridY
            useMesh
            enableSlices="x"
            axisBottom={{
              tickSize: 0,
              tickPadding: 10,
              tickValues: xTicks,
              format: (value) => formatCalendarDay(String(value), "monthDay"),
            }}
            axisLeft={{
              tickValues: 5,
              format: (value) => formatCount(Number(value), 1),
            }}
            markers={
              targetInUnit != null
                ? [
                    {
                      axis: "y",
                      value: targetInUnit,
                      lineStyle: {
                        stroke: "var(--muted-foreground)",
                        strokeWidth: 1,
                        strokeDasharray: "4 4",
                      },
                      legend: `Target ${formatWeight(targetWeightKg, unit, 1)}`,
                      legendPosition: "top-left",
                      textStyle: {
                        fill: "var(--muted-foreground)",
                        fontSize: 10,
                        fontFamily: "var(--font-mono)",
                      },
                    },
                  ]
                : undefined
            }
            sliceTooltip={({ slice }) => {
              const rawDate = String(slice.points[0]?.data.x ?? "");
              return (
                <ChartTooltip>
                  <div className="mb-1 font-medium">
                    {formatCalendarDay(rawDate, "dateShort")}
                  </div>
                  {slice.points.map((point) => (
                    <div key={point.id} className="flex items-center gap-2">
                      {point.seriesId === SCALE_WEIGHT_SERIES_ID ? (
                        <ChartSwatch
                          color={point.seriesColor}
                          className="size-2 rounded-full"
                        />
                      ) : (
                        <LineSwatch
                          color={point.seriesColor}
                          dashed={point.seriesId === IMPORTED_TREND_SERIES_ID}
                        />
                      )}
                      <span>{String(point.seriesId)}</span>
                      <strong className="ml-auto pl-3">
                        {formatCount(Number(point.data.y), 1)} {unit}
                      </strong>
                    </div>
                  ))}
                </ChartTooltip>
              );
            }}
            theme={nivoChartTheme}
          />
        </div>
      )}
    </NivoChartCard>
  );
}

export function ExpenditureIntakeChart({
  series,
  activeTargetKcal,
  latestState,
}: {
  series: readonly CoachingDailyStateOut[];
  activeTargetKcal: number | null;
  latestState: CoachingDailyStateOut | null;
}) {
  const {
    lineData,
    rows,
    xTicks,
    yBounds,
    hasBenchmark,
    hasAnyEnergy,
    validIntakeDays,
    heldDates,
  } = useMemo(() => {
    const dates = series.map((d) => d.date);
    const expenditurePoints: Array<{ x: string; y: number | null }> = [];
    const intakePoints: Array<{ x: string; y: number | null }> = [];
    const benchmarkPoints: Array<{ x: string; y: number | null }> = [];
    const numericValues: number[] = [];
    const pausedDateSet = new Set<string>();

    let hasBench = false;
    let validDays = 0;

    for (const day of series) {
      const exp =
        day.expenditureKcal != null ? Math.round(day.expenditureKcal) : null;
      const isValidIntake =
        (day.dayCompleteness === "complete" ||
          day.dayCompleteness === "fasting") &&
        day.intakeKcal != null;
      const intake = isValidIntake ? Math.round(day.intakeKcal!) : null;
      const bench =
        day.benchmarks?.expenditureKcal != null
          ? Math.round(day.benchmarks.expenditureKcal)
          : null;

      if (exp != null) numericValues.push(exp);
      if (intake != null) {
        numericValues.push(intake);
        validDays++;
      }
      if (bench != null) {
        numericValues.push(bench);
        hasBench = true;
      }
      if (day.isHeld) pausedDateSet.add(day.date);

      expenditurePoints.push({ x: day.date, y: exp });
      intakePoints.push({ x: day.date, y: intake });
      benchmarkPoints.push({ x: day.date, y: bench });
    }

    if (activeTargetKcal != null && numericValues.length > 0) {
      numericValues.push(activeTargetKcal);
    }

    const builtSeries: CoachingChartSeries[] = [
      ...(hasBench
        ? [
            {
              id: IMPORTED_EXPENDITURE_SERIES_ID,
              color: BENCHMARK_COLOR,
              data: benchmarkPoints,
            },
          ]
        : []),
      {
        id: LOGGED_INTAKE_SERIES_ID,
        color: INTAKE_COLOR,
        data: intakePoints,
      },
      {
        id: EXPENDITURE_SERIES_ID,
        color: TREND_COLOR,
        data: expenditurePoints,
      },
    ];

    const tableRows: ChartRowsDatum[] = [...series]
      .reverse()
      .filter(
        (day) =>
          day.expenditureKcal != null ||
          day.intakeKcal != null ||
          day.benchmarks?.expenditureKcal != null ||
          day.dayCompleteness !== "untracked",
      )
      .map((day) => {
        const parts: string[] = [];
        if (day.intakeKcal != null) {
          const src = day.intakeSource
            ? INTAKE_SOURCE_LABELS[day.intakeSource]
            : null;
          parts.push(
            `Intake ${formatKcal(day.intakeKcal)} (${COMPLETENESS_LABELS[day.dayCompleteness]}${src ? ` · ${src}` : ""})`,
          );
        } else {
          parts.push(COMPLETENESS_LABELS[day.dayCompleteness]);
        }
        if (day.expenditureUncertaintyKcal != null) {
          parts.push(
            `±${formatCount(Math.round(day.expenditureUncertaintyKcal))} kcal`,
          );
        }
        if (day.isHeld && day.holdReason) {
          parts.push(`Paused: ${HOLD_REASON_LABELS[day.holdReason]}`);
        }
        if (day.benchmarks?.expenditureKcal != null) {
          parts.push(`Imported ${formatKcal(day.benchmarks.expenditureKcal)}`);
        }
        return {
          key: day.date,
          label: formatCalendarDay(day.date, "dateShort"),
          value: Math.round(
            day.expenditureKcal ??
              day.intakeKcal ??
              day.benchmarks?.expenditureKcal ??
              0,
          ),
          color: day.expenditureKcal != null ? TREND_COLOR : INTAKE_COLOR,
          pattern: day.isHeld ? "hatch" : undefined,
          detail: parts.join(" · "),
        };
      });

    return {
      lineData: builtSeries,
      rows: tableRows,
      xTicks: selectSparseDateTicks(dates, 5),
      yBounds: paddedBounds(numericValues, 400, 0.14),
      hasBenchmark: hasBench,
      hasAnyEnergy: numericValues.length > 0,
      validIntakeDays: validDays,
      heldDates: pausedDateSet,
    };
  }, [activeTargetKcal, series]);

  const layers = useMemo<readonly LineSvgLayer<CoachingChartSeries>[]>(
    () => [
      "grid",
      "markers",
      "axes",
      "crosshair",
      createTrendLinesLayer({
        primarySeriesId: EXPENDITURE_SERIES_ID,
        benchmarkSeriesId: IMPORTED_EXPENDITURE_SERIES_ID,
        dashedDates: heldDates,
      }),
      createMeasurementDotsLayer({
        dotSeriesId: LOGGED_INTAKE_SERIES_ID,
      }),
      "slices",
      "mesh",
      "legends",
    ],
    [heldDates],
  );

  const metaParts: string[] = [];
  if (latestState?.expenditureKcal != null) {
    if (latestState.isHeld) {
      metaParts.push("Estimate paused");
    } else {
      metaParts.push(CONFIDENCE_LABELS[latestState.confidence]);
    }
    if (latestState.expenditureUncertaintyKcal != null) {
      metaParts.push(
        `±${formatCount(Math.round(latestState.expenditureUncertaintyKcal))} kcal`,
      );
    }
    metaParts.push(
      `${formatCount(validIntakeDays)} logged ${validIntakeDays === 1 ? "day" : "days"}`,
    );
  } else {
    metaParts.push("Needs 7+ days of intake and weigh-ins");
  }

  return (
    <NivoChartCard
      title="Adaptive expenditure & intake"
      meta={metaParts.join(" · ")}
      rows={rows}
      rowsLabel="Daily adaptive expenditure and logged intake"
      formatValue={(value) => formatKcal(value)}
      total={null}
      legend={
        hasAnyEnergy ? (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <LineSwatch
                color={TREND_COLOR}
                dashed={Boolean(latestState?.isHeld)}
              />
              {latestState?.isHeld
                ? "Expenditure (paused)"
                : "Adaptive expenditure"}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch
                color={INTAKE_COLOR}
                className="size-2 rounded-full"
              />
              Logged intake ({formatCount(validIntakeDays)}d)
            </span>
            {hasBenchmark && (
              <span className="inline-flex items-center gap-1.5">
                <LineSwatch color={BENCHMARK_COLOR} dashed />
                Imported benchmark
              </span>
            )}
            {heldDates.size > 0 && !latestState?.isHeld && (
              <span className="inline-flex items-center gap-1.5">
                <LineSwatch color={TREND_COLOR} dashed />
                Paused days
              </span>
            )}
          </p>
        ) : null
      }
    >
      {!hasAnyEnergy ? (
        <EmptyState
          size="page"
          icon={CaloriesIcon}
          description="Adaptive expenditure updates once logged intake and weigh-ins span 7+ days. Untracked days are never counted as 0 kcal."
          className="min-h-56 justify-center"
        >
          No expenditure or intake history yet
        </EmptyState>
      ) : (
        <div className="h-[260px]">
          <ResponsiveLine
            {...nivoMotion}
            data={lineData}
            curve="monotoneX"
            layers={layers}
            margin={{ top: 16, right: 28, bottom: 34, left: 56 }}
            xScale={{ type: "point" }}
            yScale={{
              type: "linear",
              min: Math.max(0, yBounds.min),
              max: yBounds.max,
              stacked: false,
            }}
            colors={(datum) => datum.color}
            enablePoints={false}
            enableGridX={false}
            enableGridY
            useMesh
            enableSlices="x"
            axisBottom={{
              tickSize: 0,
              tickPadding: 10,
              tickValues: xTicks,
              format: (value) => formatCalendarDay(String(value), "monthDay"),
            }}
            axisLeft={{
              tickValues: 5,
              format: (value) => formatCount(Number(value), 0),
            }}
            markers={
              activeTargetKcal != null
                ? [
                    {
                      axis: "y",
                      value: activeTargetKcal,
                      lineStyle: {
                        stroke: "var(--muted-foreground)",
                        strokeWidth: 1,
                        strokeDasharray: "4 4",
                      },
                      legend: `Target ${formatKcal(activeTargetKcal)}`,
                      legendPosition: "top-left",
                      textStyle: {
                        fill: "var(--muted-foreground)",
                        fontSize: 10,
                        fontFamily: "var(--font-mono)",
                      },
                    },
                  ]
                : undefined
            }
            sliceTooltip={({ slice }) => {
              const rawDate = String(slice.points[0]?.data.x ?? "");
              const day = series.find((entry) => entry.date === rawDate);
              return (
                <ChartTooltip>
                  <div className="mb-1 font-medium">
                    {formatCalendarDay(rawDate, "dateShort")}
                  </div>
                  {slice.points.map((point) => (
                    <div key={point.id} className="flex items-center gap-2">
                      {point.seriesId === LOGGED_INTAKE_SERIES_ID ? (
                        <ChartSwatch
                          color={point.seriesColor}
                          className="size-2 rounded-full"
                        />
                      ) : (
                        <LineSwatch
                          color={point.seriesColor}
                          dashed={
                            point.seriesId === IMPORTED_EXPENDITURE_SERIES_ID ||
                            (point.seriesId === EXPENDITURE_SERIES_ID &&
                              Boolean(day?.isHeld))
                          }
                        />
                      )}
                      <span>{String(point.seriesId)}</span>
                      <strong className="ml-auto pl-3">
                        {formatKcal(Number(point.data.y))}
                      </strong>
                    </div>
                  ))}
                  {day && (
                    <div className="mt-1 border-t border-border pt-1 text-2xs text-muted-foreground">
                      {COMPLETENESS_LABELS[day.dayCompleteness]}
                      {day.expenditureUncertaintyKcal != null
                        ? ` · ±${formatCount(Math.round(day.expenditureUncertaintyKcal))} kcal`
                        : ""}
                      {day.isHeld && day.holdReason
                        ? ` · Paused (${HOLD_REASON_LABELS[day.holdReason]})`
                        : ""}
                    </div>
                  )}
                </ChartTooltip>
              );
            }}
            theme={nivoChartTheme}
          />
        </div>
      )}
    </NivoChartCard>
  );
}
