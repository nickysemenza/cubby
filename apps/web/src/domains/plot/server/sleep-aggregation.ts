import {
  HOUSEHOLD_TIMEZONE,
  householdDateTime,
  shiftPlainDate,
} from "~/lib/household-date";

export type SleepStageKey =
  | "asleepREM"
  | "asleepDeep"
  | "asleepCore"
  | "asleepUnspecified"
  | "awake";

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
}

/** Higher priority wins when overlapping devices/sources disagree on stage. */
const STAGE_PRIORITY: Record<SleepStageKey, number> = {
  asleepREM: 5,
  asleepDeep: 4,
  asleepCore: 3,
  asleepUnspecified: 2,
  awake: 1,
};

const VALID_STAGES = new Set<string>(Object.keys(STAGE_PRIORITY));

function normalizeSleepStage(label: string | null): SleepStageKey | null {
  if (!label) return null;
  if (VALID_STAGES.has(label)) return label as SleepStageKey;
  return null;
}

/** Local 18:00 timestamp for a civil date `YYYY-MM-DD` in the household timezone. */
function local1800Ms(plainDate: string): number {
  return householdDateTime(plainDate, 18 * 60).getTime();
}

/**
 * Aggregate HealthKit `HKCategoryTypeIdentifierSleepAnalysis` intervals by
 * wake date (`[D-1 18:00, D 18:00)` in `HOUSEHOLD_TIMEZONE`).
 *
 * Guarantees:
 * - Intervals crossing a local 18:00 boundary are clipped cleanly into each night.
 * - Overlapping intervals from multiple sources (Watch + iPhone) are unioned via
 *   an exact sweep-line so total asleep duration is never double-counted.
 * - Conflicting overlapping stages resolve deterministically by stage specificity
 *   (`REM > Deep > Core > Unspecified > Awake`), so
 *   `REM + Deep + Core + Unspecified === totalAsleepHours`.
 * - `inBed` samples are ignored for sleep duration and stages.
 * - Nights with no asleep intervals are omitted (caller keeps them `null`).
 */
export function aggregateSleepByWakeDate(
  samples: readonly RawSleepSample[],
  range: { dateFrom: string; dateTo: string },
  _timeZone = HOUSEHOLD_TIMEZONE,
): Map<string, SleepNightSummary> {
  // Build ordered wake-date boundaries: wake date D covers [18:00 on D-1, 18:00 on D).
  const nights: Array<{ wakeDate: string; startMs: number; endMs: number }> =
    [];
  for (
    let day = range.dateFrom;
    day <= range.dateTo;
    day = shiftPlainDate(day, 1)
  ) {
    nights.push({
      wakeDate: day,
      startMs: local1800Ms(shiftPlainDate(day, -1)),
      endMs: local1800Ms(day),
    });
  }
  if (nights.length === 0) return new Map();

  const windowStart = nights[0]!.startMs;
  const windowEnd = nights.at(-1)!.endMs;

  // Bucket clipped intervals into each wake date.
  const perNight = new Map<
    string,
    Array<{ start: number; end: number; stage: SleepStageKey }>
  >();

  for (const sample of samples) {
    const stage = normalizeSleepStage(sample.label);
    if (!stage) continue;
    const rawStart = sample.start.getTime();
    const rawEnd = sample.end.getTime();
    if (
      !Number.isFinite(rawStart) ||
      !Number.isFinite(rawEnd) ||
      rawEnd <= rawStart
    ) {
      continue;
    }
    if (rawEnd <= windowStart || rawStart >= windowEnd) continue;

    // Find the first overlapping wake window. Civil nights can span 23 or 25 hours.
    let low = 0;
    let high = nights.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (nights[middle]!.endMs <= rawStart) low = middle + 1;
      else high = middle;
    }
    for (let index = low; index < nights.length; index++) {
      const night = nights[index]!;
      if (rawEnd <= night.startMs) break;
      const clippedStart = Math.max(rawStart, night.startMs);
      const clippedEnd = Math.min(rawEnd, night.endMs);
      if (clippedEnd <= clippedStart) continue;
      let list = perNight.get(night.wakeDate);
      if (!list) {
        list = [];
        perNight.set(night.wakeDate, list);
      }
      list.push({ start: clippedStart, end: clippedEnd, stage });
    }
  }

  const results = new Map<string, SleepNightSummary>();

  for (const [wakeDate, intervals] of perNight) {
    // Exact sweep-line across unique timestamps.
    const coords = new Set<number>();
    for (const iv of intervals) {
      coords.add(iv.start);
      coords.add(iv.end);
    }
    const sorted = [...coords].sort((a, b) => a - b);

    const msByStage: Record<SleepStageKey, number> = {
      asleepREM: 0,
      asleepDeep: 0,
      asleepCore: 0,
      asleepUnspecified: 0,
      awake: 0,
    };

    for (let i = 0; i < sorted.length - 1; i++) {
      const segStart = sorted[i]!;
      const segEnd = sorted[i + 1]!;
      if (segEnd <= segStart) continue;
      let winner: SleepStageKey | null = null;
      let bestPriority = 0;
      for (const iv of intervals) {
        if (iv.start <= segStart && iv.end >= segEnd) {
          const prio = STAGE_PRIORITY[iv.stage];
          if (prio > bestPriority) {
            bestPriority = prio;
            winner = iv.stage;
          }
        }
      }
      if (winner) {
        msByStage[winner] += segEnd - segStart;
      }
    }

    const asleepMs =
      msByStage.asleepREM +
      msByStage.asleepDeep +
      msByStage.asleepCore +
      msByStage.asleepUnspecified;

    if (asleepMs <= 0) continue;

    const toHours = (ms: number) => Math.round((ms / 3_600_000) * 100) / 100;
    const rem = toHours(msByStage.asleepREM);
    const deep = toHours(msByStage.asleepDeep);
    const core = toHours(msByStage.asleepCore);
    const unspec = toHours(msByStage.asleepUnspecified);
    const awake = toHours(msByStage.awake);
    // Compute total asleep from raw milliseconds before rounding so multiple
    // short asleep segments never round down to 0h prematurely.
    const totalAsleepHours = toHours(asleepMs);

    results.set(wakeDate, {
      wakeDate,
      totalAsleepHours,
      stages: {
        asleepREM: rem,
        asleepDeep: deep,
        asleepCore: core,
        asleepUnspecified: unspec,
        awake,
      },
    });
  }

  return results;
}
