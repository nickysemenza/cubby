import type {
  CoachingConfidence,
  CoachingDailyStateOut,
  CoachingOverviewOut,
} from "@cubby/schemas/coaching";

import { BODY_WEIGHT_UNIT, kgToLb } from "~/lib/body-weight";
import { formatCount } from "~/lib/number-format";

export function formatSignedWeightDelta(
  deltaKg: number | null | undefined,
  decimals = 2,
): string {
  if (deltaKg == null || !Number.isFinite(deltaKg)) return "—";
  const converted = kgToLb(deltaKg);
  const formatted = formatCount(Math.abs(converted), decimals);
  if (formatted === "0") return `0 ${BODY_WEIGHT_UNIT}`;
  const sign = converted > 0 ? "+" : "-";
  return `${sign}${formatted} ${BODY_WEIGHT_UNIT}`;
}

export function formatWeightVelocity(
  kgPerWeek: number | null | undefined,
): string {
  if (kgPerWeek == null || !Number.isFinite(kgPerWeek)) return "—";
  return `${formatSignedWeightDelta(kgPerWeek, 2)}/wk`;
}

export function formatGrams(grams: number | null | undefined): string {
  if (grams == null || !Number.isFinite(grams)) return "—";
  return `${formatCount(Math.round(grams), 0)} g`;
}

export type ConfidenceTone = "positive" | "secondary" | "warning" | "outline";

export function confidenceBadgeVariant(
  confidence: CoachingConfidence,
): ConfidenceTone {
  switch (confidence) {
    case "high":
      return "positive";
    case "medium":
      return "secondary";
    case "low":
      return "warning";
    case "none":
      return "outline";
  }
}

export function hasImportedHistoryContext(
  overview: CoachingOverviewOut,
): boolean {
  if (overview.historySummary.hasHistoricalData) return true;
  if (overview.program?.cutoverDate != null) return true;
  return overview.series.some(
    (day) =>
      day.benchmarks != null &&
      (day.benchmarks.trendWeightKg != null ||
        day.benchmarks.expenditureKcal != null ||
        day.benchmarks.historicalTargetKcal != null),
  );
}

interface ReplayComparisonRow {
  date: string;
  computedTrendKg: number | null;
  importedTrendKg: number | null;
  trendDeltaKg: number | null;
  trendSource: string | null;
  computedExpenditureKcal: number | null;
  importedExpenditureKcal: number | null;
  expenditureDeltaKcal: number | null;
  expenditureSource: string | null;
  historicalTargetKcal: number | null;
  historicalTargetSource: string | null;
}

/** One table row per day with an imported benchmark, newest first. */
export function replayComparisonRows(
  series: readonly CoachingDailyStateOut[],
): ReplayComparisonRow[] {
  const delta = (computed: number | null, imported: number | null) =>
    computed != null && imported != null ? computed - imported : null;
  return series
    .flatMap((day): ReplayComparisonRow[] => {
      const b = day.benchmarks;
      if (
        !b ||
        (b.trendWeightKg == null &&
          b.expenditureKcal == null &&
          b.historicalTargetKcal == null)
      )
        return [];
      return [
        {
          date: day.date,
          computedTrendKg: day.trendWeightKg,
          importedTrendKg: b.trendWeightKg,
          trendDeltaKg: delta(day.trendWeightKg, b.trendWeightKg),
          trendSource: b.trendSource,
          computedExpenditureKcal: day.expenditureKcal,
          importedExpenditureKcal: b.expenditureKcal,
          expenditureDeltaKcal: delta(day.expenditureKcal, b.expenditureKcal),
          expenditureSource: b.expenditureSource,
          historicalTargetKcal: b.historicalTargetKcal,
          historicalTargetSource: b.historicalTargetSource,
        },
      ];
    })
    .reverse();
}
