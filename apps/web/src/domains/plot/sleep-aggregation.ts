import { resolveSleepByWakeDate, type SleepStageKey } from "./sleep-stages";

export type { SleepStageKey };

export interface RawSleepSample {
  start: Date;
  end: Date;
  label: string | null;
}

export interface SleepNightSummary {
  wakeDate: string;
  /** Exact union of all asleep intervals (REM + Deep + Core + Unspecified), in hours. */
  totalAsleepHours: number;
  stages: Record<SleepStageKey, number>;
  /** Asleep time as sorted, non-overlapping intervals (awake gaps excluded). */
  asleepIntervals: Array<{ start: Date; end: Date }>;
}

/**
 * Aggregate HealthKit `HKCategoryTypeIdentifierSleepAnalysis` intervals by
 * wake date (`[D-1 18:00, D 18:00)` in `HOUSEHOLD_TIMEZONE`).
 *
 * Uses the canonical conflict rules in `resolveSleepByWakeDate` and omits
 * nights without asleep intervals. Each stage and the total round to
 * hundredths of an hour independently.
 */
export function aggregateSleepByWakeDate(
  samples: readonly RawSleepSample[],
  range: { dateFrom: string; dateTo: string },
): Map<string, SleepNightSummary> {
  const resolved = resolveSleepByWakeDate(samples, range);
  const results = new Map<string, SleepNightSummary>();
  const toHours = (ms: number) => Math.round((ms / 3_600_000) * 100) / 100;

  for (const [wakeDate, night] of resolved) {
    const { msByStage, asleepMs } = night;
    const asleepIntervals: SleepNightSummary["asleepIntervals"] = [];
    for (const { stage, startMs, endMs } of night.segments) {
      if (stage === "awake") continue;
      const last = asleepIntervals.at(-1);
      if (last?.end.getTime() === startMs) last.end = new Date(endMs);
      else
        asleepIntervals.push({
          start: new Date(startMs),
          end: new Date(endMs),
        });
    }
    results.set(wakeDate, {
      wakeDate,
      totalAsleepHours: toHours(asleepMs),
      stages: {
        asleepREM: toHours(msByStage.asleepREM),
        asleepDeep: toHours(msByStage.asleepDeep),
        asleepCore: toHours(msByStage.asleepCore),
        asleepUnspecified: toHours(msByStage.asleepUnspecified),
        awake: toHours(msByStage.awake),
      },
      asleepIntervals,
    });
  }

  return results;
}
