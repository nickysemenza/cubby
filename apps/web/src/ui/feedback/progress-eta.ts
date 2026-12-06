import { formatMinutesSeconds } from "~/lib/format-duration";

/**
 * Generic pace and ETA tracking for counted client-side or streamed operations
 * (cookbook triage/images/import/photos, bulk uploads, etc.), mirroring
 * `@cubby/schemas/run-work-progress`'s rolling-interval model.
 */

export type ProgressInterval = {
  readonly processed: number;
  readonly elapsedMs: number;
};

export type CountedProgressState = {
  readonly done: number;
  readonly total: number;
  readonly active?: number;
  readonly failed?: number;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
  readonly intervals: readonly ProgressInterval[];
};

const MAX_INTERVALS = 12;
const MIN_ELAPSED_FOR_ETA_MS = 1_500;

/** Start a fresh counted progress tracker at `nowMs`. */
export function startCountedProgress(
  total: number,
  nowMs = Date.now(),
): CountedProgressState {
  return {
    done: 0,
    total: Math.max(0, total),
    active: 0,
    failed: 0,
    startedAtMs: nowMs,
    updatedAtMs: nowMs,
    intervals: [],
  };
}

/**
 * Advance a counted progress snapshot, appending a rolling interval whenever
 * settled work increases. Preserves `startedAtMs` across updates.
 */
export function advanceCountedProgress(
  previous: CountedProgressState | undefined,
  next: {
    done: number;
    total: number;
    active?: number;
    failed?: number;
  },
  nowMs = Date.now(),
): CountedProgressState {
  if (!previous) {
    const started = startCountedProgress(next.total, nowMs);
    return {
      ...started,
      done: next.done,
      active: next.active ?? 0,
      failed: next.failed ?? 0,
    };
  }
  const deltaDone = next.done - previous.done;
  const deltaMs = nowMs - previous.updatedAtMs;
  const intervals =
    deltaDone > 0 && deltaMs > 0
      ? [
          ...previous.intervals,
          { processed: deltaDone, elapsedMs: deltaMs },
        ].slice(-MAX_INTERVALS)
      : previous.intervals;
  return {
    done: next.done,
    total: Math.max(next.total, next.done),
    active: next.active ?? previous.active ?? 0,
    failed: next.failed ?? previous.failed ?? 0,
    startedAtMs: previous.startedAtMs,
    updatedAtMs: deltaDone > 0 ? nowMs : previous.updatedAtMs,
    intervals,
  };
}

/**
 * Estimate remaining seconds from rolling intervals (or overall pace once
 * enough work has settled). Returns `null` when idle, done, or too early.
 */
export function estimateRemainingSeconds(
  progress: CountedProgressState,
  nowMs = Date.now(),
): number | null {
  const remaining = progress.total - progress.done;
  if (progress.total <= 0 || remaining <= 0 || progress.done <= 0) return null;
  const totalElapsedMs = nowMs - progress.startedAtMs;
  if (totalElapsedMs < MIN_ELAPSED_FOR_ETA_MS) return null;

  const recentIntervals = progress.intervals;
  if (recentIntervals.length >= 2) {
    const recentItems = recentIntervals.reduce((s, i) => s + i.processed, 0);
    const recentMs = recentIntervals.reduce((s, i) => s + i.elapsedMs, 0);
    if (recentItems > 0 && recentMs > 0) {
      return Math.max(
        1,
        Math.round((remaining * recentMs) / (1000 * recentItems)),
      );
    }
  }

  return Math.max(
    1,
    Math.round((remaining * totalElapsedMs) / (1000 * progress.done)),
  );
}

/** Format an ETA in seconds using the same coarse rounding as Run headers. */
export function formatShortEta(seconds: number): string {
  if (seconds < 60) return `~${Math.max(1, Math.round(seconds))} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `~${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem ? `~${hours} h ${rem} min` : `~${hours} h`;
}

/**
 * Compact muted status note for `ProgressMeter`: active count, ETA, and elapsed
 * time (e.g. `4 active · ~18 s left · 0:24`).
 */
export function formatCountedProgressNote(
  progress: CountedProgressState,
  nowMs = Date.now(),
): string | undefined {
  const parts: string[] = [];
  if (progress.active && progress.active > 0) {
    parts.push(`${progress.active} in flight`);
  }
  const etaSeconds = estimateRemainingSeconds(progress, nowMs);
  if (etaSeconds !== null) {
    parts.push(`${formatShortEta(etaSeconds)} left`);
  }
  const elapsedMs = Math.max(0, nowMs - progress.startedAtMs);
  if (elapsedMs >= 1_000) {
    parts.push(formatMinutesSeconds(elapsedMs));
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}
