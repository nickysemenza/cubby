import { householdDateTime, shiftPlainDate } from "~/lib/household-date";

export type SleepStageKey =
  | "asleepREM"
  | "asleepDeep"
  | "asleepCore"
  | "asleepUnspecified"
  | "awake";

/** Higher priority wins when overlapping devices/sources disagree on stage. */
export const SLEEP_STAGE_PRIORITY: Record<SleepStageKey, number> = {
  asleepREM: 5,
  asleepDeep: 4,
  asleepCore: 3,
  asleepUnspecified: 2,
  awake: 1,
};

export const ASLEEP_STAGE_KEYS: readonly SleepStageKey[] = [
  "asleepREM",
  "asleepDeep",
  "asleepCore",
  "asleepUnspecified",
];

export const ALL_SLEEP_STAGE_KEYS: readonly SleepStageKey[] = [
  "asleepREM",
  "asleepDeep",
  "asleepCore",
  "asleepUnspecified",
  "awake",
];

const VALID_STAGES = new Set<string>(ALL_SLEEP_STAGE_KEYS);

export function normalizeSleepStage(
  label: string | null | undefined,
): SleepStageKey | null {
  if (!label) return null;
  if (VALID_STAGES.has(label)) return label as SleepStageKey;
  return null;
}

/**
 * Return the exact set of HealthKit sleep stage labels required to compute
 * canonical conflict-resolved evidence for a sleep metric/stage:
 * - `health.sleep_duration` needs all asleep stages (awake has lowest priority
 *   and never overrides asleep stages).
 * - `health.sleep_stages` scoped to stage `S` needs `S` plus every stage with
 *   higher priority than `S` (and for `awake`, all asleep stages are also
 *   needed to match wake-date omission when `asleepMs <= 0`).
 */
export function requiredSleepEvidenceStages(
  metric: "health.sleep_duration" | "health.sleep_stages",
  sleepStageKey: string | null,
): SleepStageKey[] {
  if (metric === "health.sleep_duration") {
    return [...ASLEEP_STAGE_KEYS];
  }
  const normalized = normalizeSleepStage(sleepStageKey);
  if (!normalized) {
    return [...ALL_SLEEP_STAGE_KEYS];
  }
  const minPriority = SLEEP_STAGE_PRIORITY[normalized];
  return ALL_SLEEP_STAGE_KEYS.filter(
    (stage) => SLEEP_STAGE_PRIORITY[stage] >= minPriority,
  );
}

export interface SleepWakeWindow {
  wakeDate: string;
  startMs: number;
  endMs: number;
}

export interface SleepIntervalInput {
  start: Date | string;
  end: Date | string;
  label?: string | null;
}

export interface ResolvedSleepSegment<T extends SleepIntervalInput> {
  wakeDate: string;
  nightStartMs: number;
  nightEndMs: number;
  startMs: number;
  endMs: number;
  stage: SleepStageKey;
  /** Winning samples covering this elementary segment (same stage). */
  samples: readonly T[];
}

export interface ResolvedSleepNight<T extends SleepIntervalInput> {
  wakeDate: string;
  nightStartMs: number;
  nightEndMs: number;
  msByStage: Record<SleepStageKey, number>;
  asleepMs: number;
  segments: readonly ResolvedSleepSegment<T>[];
}

/** Local 18:00 timestamp for a civil date `YYYY-MM-DD` in the household timezone. */
export function localSleep1800Ms(plainDate: string): number {
  return householdDateTime(plainDate, 18 * 60).getTime();
}

export function buildSleepWakeWindows(range: {
  dateFrom: string;
  dateTo: string;
}): SleepWakeWindow[] {
  const nights: SleepWakeWindow[] = [];
  for (
    let day = range.dateFrom;
    day <= range.dateTo;
    day = shiftPlainDate(day, 1)
  ) {
    nights.push({
      wakeDate: day,
      startMs: localSleep1800Ms(shiftPlainDate(day, -1)),
      endMs: localSleep1800Ms(day),
    });
  }
  return nights;
}

function toTimestampMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

/**
 * Canonical wake-date sweep-line conflict resolver shared by server sleep
 * aggregation and client sleep evidence inspection.
 *
 * Guarantees:
 * - Wake date `D` covers `[D-1 18:00, D 18:00)` in `HOUSEHOLD_TIMEZONE`,
 *   including 23h spring-forward and 25h fall-back DST nights.
 * - Intervals crossing local 18:00 boundaries are clipped cleanly into each night.
 * - Overlapping intervals from multiple devices/sources are unioned without
 *   double-counting.
 * - Conflicting overlapping stages resolve deterministically by stage specificity
 *   (`asleepREM > asleepDeep > asleepCore > asleepUnspecified > awake`).
 * - Non-sleep labels (`inBed`, null, unknown) and non-positive intervals are ignored.
 * - Nights with `asleepMs <= 0` are omitted.
 */
export function resolveSleepByWakeDate<T extends SleepIntervalInput>(
  samples: readonly T[],
  range: { dateFrom: string; dateTo: string },
): Map<string, ResolvedSleepNight<T>> {
  const nights = buildSleepWakeWindows(range);
  if (nights.length === 0) return new Map();

  const windowStart = nights[0]!.startMs;
  const windowEnd = nights.at(-1)!.endMs;

  const perNight = new Map<
    string,
    {
      night: SleepWakeWindow;
      intervals: Array<{
        start: number;
        end: number;
        stage: SleepStageKey;
        sample: T;
      }>;
    }
  >();

  for (const sample of samples) {
    const stage = normalizeSleepStage(sample.label);
    if (!stage) continue;
    const rawStart = toTimestampMs(sample.start);
    const rawEnd = toTimestampMs(sample.end);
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
      let bucket = perNight.get(night.wakeDate);
      if (!bucket) {
        bucket = { night, intervals: [] };
        perNight.set(night.wakeDate, bucket);
      }
      bucket.intervals.push({
        start: clippedStart,
        end: clippedEnd,
        stage,
        sample,
      });
    }
  }

  const results = new Map<string, ResolvedSleepNight<T>>();

  for (const night of nights) {
    const bucket = perNight.get(night.wakeDate);
    if (!bucket) continue;
    const { intervals } = bucket;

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
    const segments: ResolvedSleepSegment<T>[] = [];

    for (let i = 0; i < sorted.length - 1; i++) {
      const segStart = sorted[i]!;
      const segEnd = sorted[i + 1]!;
      if (segEnd <= segStart) continue;
      let winner: SleepStageKey | null = null;
      let bestPriority = 0;
      for (const iv of intervals) {
        if (iv.start <= segStart && iv.end >= segEnd) {
          const prio = SLEEP_STAGE_PRIORITY[iv.stage];
          if (prio > bestPriority) {
            bestPriority = prio;
            winner = iv.stage;
          }
        }
      }
      if (!winner) continue;

      const winningSamples: T[] = [];
      for (const iv of intervals) {
        if (iv.stage === winner && iv.start <= segStart && iv.end >= segEnd) {
          if (!winningSamples.includes(iv.sample)) {
            winningSamples.push(iv.sample);
          }
        }
      }
      msByStage[winner] += segEnd - segStart;
      segments.push({
        wakeDate: night.wakeDate,
        nightStartMs: night.startMs,
        nightEndMs: night.endMs,
        startMs: segStart,
        endMs: segEnd,
        stage: winner,
        samples: winningSamples,
      });
    }

    const asleepMs =
      msByStage.asleepREM +
      msByStage.asleepDeep +
      msByStage.asleepCore +
      msByStage.asleepUnspecified;

    if (asleepMs <= 0) continue;

    results.set(night.wakeDate, {
      wakeDate: night.wakeDate,
      nightStartMs: night.startMs,
      nightEndMs: night.endMs,
      msByStage,
      asleepMs,
      segments,
    });
  }

  return results;
}
