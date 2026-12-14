import type { CoachingDailyStateOut } from "@cubby/schemas/coaching";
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

function selectSparseDateTicks(
  dates: readonly string[],
  maxTicks = 6,
): string[] {
  if (dates.length <= maxTicks) return [...dates];
  const step = Math.ceil((dates.length - 1) / (maxTicks - 1));
  const ticks: string[] = [];
  for (let i = 0; i < dates.length; i += step) {
    ticks.push(dates[i]!);
  }
  const last = dates[dates.length - 1];
  if (last && ticks[ticks.length - 1] !== last) {
    ticks.push(last);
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

    const builtSeries = [
      ...(hasBench
        ? [
            {
              id: "Imported trend",
              color: BENCHMARK_COLOR,
              data: benchmarkPoints,
            },
          ]
        : []),
      {
        id: "Scale weight",
        color: SCALE_COLOR,
        data: scalePoints,
      },
      {
        id: "Trend weight",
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
      xTicks: selectSparseDateTicks(dates, 6),
      yBounds: paddedBounds(numericValues, unit === "lb" ? 4 : 2),
      hasBenchmark: hasBench,
      weighInCount: weighIns,
      hasAnyWeight: numericValues.length > 0,
    };
  }, [series, targetWeightKg, unit]);

  const targetInUnit =
    targetWeightKg != null ? kgToUnit(targetWeightKg, unit) : null;

  const meta = hasAnyWeight
    ? `${formatCount(weighInCount)} scale ${weighInCount === 1 ? "weigh-in" : "weigh-ins"} · Huber-damped causal trend`
    : "No scale weigh-ins in this window";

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
              <ChartSwatch color={TREND_COLOR} />
              Trend weight
            </span>
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch color={SCALE_COLOR} pattern="dots" />
              Scale weigh-in
            </span>
            {hasBenchmark && (
              <span className="inline-flex items-center gap-1.5">
                <ChartSwatch color={BENCHMARK_COLOR} pattern="hatch" />
                Imported benchmark (separate)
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
          description="Scale readings sync from Apple Health (InBody preferred) or historical imports. Missing days stay blank rather than zero."
          className="min-h-56 justify-center"
        >
          No weight readings in this window
        </EmptyState>
      ) : (
        <div className="h-[260px]">
          <ResponsiveLine
            {...nivoMotion}
            data={lineData}
            margin={{ top: 14, right: 16, bottom: 36, left: 50 }}
            xScale={{ type: "point" }}
            yScale={{
              type: "linear",
              min: yBounds.min,
              max: yBounds.max,
              stacked: false,
            }}
            colors={(datum) => datum.color}
            lineWidth={2}
            enablePoints
            pointSize={5}
            pointColor="var(--card)"
            pointBorderWidth={2}
            pointBorderColor={{ from: "serieColor" }}
            enableGridX={false}
            enableGridY
            useMesh
            enableSlices="x"
            axisBottom={{
              tickSize: 0,
              tickPadding: 8,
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
                      <ChartSwatch color={point.seriesColor} />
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
    heldDays,
  } = useMemo(() => {
    const dates = series.map((d) => d.date);
    const expenditurePoints: Array<{ x: string; y: number | null }> = [];
    const intakePoints: Array<{ x: string; y: number | null }> = [];
    const benchmarkPoints: Array<{ x: string; y: number | null }> = [];
    const numericValues: number[] = [];

    let hasBench = false;
    let validDays = 0;
    let heldCount = 0;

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
      if (day.isHeld) heldCount++;

      expenditurePoints.push({ x: day.date, y: exp });
      intakePoints.push({ x: day.date, y: intake });
      benchmarkPoints.push({ x: day.date, y: bench });
    }

    if (activeTargetKcal != null && numericValues.length > 0) {
      numericValues.push(activeTargetKcal);
    }

    const builtSeries = [
      ...(hasBench
        ? [
            {
              id: "Imported expenditure",
              color: BENCHMARK_COLOR,
              data: benchmarkPoints,
            },
          ]
        : []),
      {
        id: "Logged intake",
        color: INTAKE_COLOR,
        data: intakePoints,
      },
      {
        id: "Adaptive expenditure",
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
          parts.push(`Held: ${HOLD_REASON_LABELS[day.holdReason]}`);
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
      xTicks: selectSparseDateTicks(dates, 6),
      yBounds: paddedBounds(numericValues, 400, 0.14),
      hasBenchmark: hasBench,
      hasAnyEnergy: numericValues.length > 0,
      validIntakeDays: validDays,
      heldDays: heldCount,
    };
  }, [activeTargetKcal, series]);

  const metaParts: string[] = [];
  if (latestState?.expenditureKcal != null) {
    metaParts.push(
      `±${formatCount(Math.round(latestState.expenditureUncertaintyKcal ?? 0))} kcal`,
    );
    metaParts.push(CONFIDENCE_LABELS[latestState.confidence]);
    if (latestState.isHeld && latestState.holdReason) {
      metaParts.push(`Held (${HOLD_REASON_LABELS[latestState.holdReason]})`);
    }
  } else {
    metaParts.push("Waiting for intake and weight history");
  }
  metaParts.push("Wearable active energy not double-counted");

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
              <ChartSwatch
                color={TREND_COLOR}
                pattern={latestState?.isHeld ? "hatch" : undefined}
              />
              Adaptive expenditure
            </span>
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch color={INTAKE_COLOR} />
              Complete / fasting intake ({formatCount(validIntakeDays)}d)
            </span>
            {hasBenchmark && (
              <span className="inline-flex items-center gap-1.5">
                <ChartSwatch color={BENCHMARK_COLOR} pattern="hatch" />
                Imported benchmark (separate)
              </span>
            )}
            {heldDays > 0 && (
              <span>
                {formatCount(heldDays)} held {heldDays === 1 ? "day" : "days"}{" "}
                in window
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
          description="Adaptive expenditure updates once logged intake and scale weights span 7+ days. Untracked days are never counted as 0 kcal."
          className="min-h-56 justify-center"
        >
          No expenditure or intake history yet
        </EmptyState>
      ) : (
        <div className="h-[260px]">
          <ResponsiveLine
            {...nivoMotion}
            data={lineData}
            margin={{ top: 14, right: 16, bottom: 36, left: 54 }}
            xScale={{ type: "point" }}
            yScale={{
              type: "linear",
              min: Math.max(0, yBounds.min),
              max: yBounds.max,
              stacked: false,
            }}
            colors={(datum) => datum.color}
            lineWidth={2}
            enablePoints
            pointSize={4}
            pointColor="var(--card)"
            pointBorderWidth={1.5}
            pointBorderColor={{ from: "serieColor" }}
            enableGridX={false}
            enableGridY
            useMesh
            enableSlices="x"
            axisBottom={{
              tickSize: 0,
              tickPadding: 8,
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
                      <ChartSwatch color={point.seriesColor} />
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
                        ? ` · Held (${HOLD_REASON_LABELS[day.holdReason]})`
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
