import { z } from "zod";

export const runWaitingOn = z.object({
  cause: z.string(),
  until: z.iso.datetime().nullable(),
  detail: z.string(),
});
export type RunWaitingOn = z.infer<typeof runWaitingOn>;

const runWorkItems = z.object({
  phase: z.string(),
  label: z.string(),
  unit: z.string(),
  processed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().nullable(),
  failures: z.number().int().nonnegative(),
  activity: z
    .enum(["computing", "publishing", "capacity", "retry", "handoff"])
    .optional(),
});
export type RunWorkItems = z.infer<typeof runWorkItems>;

export const runWorkSample = runWorkItems.extend({
  sampledAt: z.iso.datetime(),
  ratePerSecond: z.number().positive().nullable(),
  finished: z.boolean(),
  /** Consecutive progress intervals include time queued between pages. */
  intervals: z
    .array(
      z.object({
        processed: z.number().positive(),
        elapsedMs: z.number().positive(),
        holdMs: z.number().nonnegative().optional(),
      }),
    )
    .max(12)
    .optional(),
});
export type RunWorkSample = z.infer<typeof runWorkSample>;

export const runWorkSamples = z.object({
  current: runWorkSample,
  completed: z.array(runWorkSample),
});
export type RunWorkSamples = z.infer<typeof runWorkSamples>;

const runWorkPhase = runWorkSample.extend({
  state: z.enum(["running", "waiting", "paused", "completed", "failed"]),
  etaSeconds: z.number().int().nonnegative().nullable(),
  resumesAt: z.iso.datetime().nullable(),
  estimateState: z.enum(["current", "paused", "stale"]).nullable(),
});
export type RunWorkPhase = z.infer<typeof runWorkPhase>;
export const runWorkProgress = z.object({
  current: runWorkPhase,
  completed: z.array(runWorkPhase),
});
export type RunWorkProgress = z.infer<typeof runWorkProgress>;

/** A long legacy checkpoint gap has no evidence distinguishing work from a hold. */
export function activeWorkIntervals(sample: Pick<RunWorkSample, "intervals">) {
  return (sample.intervals ?? []).flatMap(
    ({ processed, elapsedMs, holdMs }) => {
      const active = elapsedMs - (holdMs ?? 0);
      return active > 0 && (holdMs !== undefined || elapsedMs <= 120_000)
        ? [{ processed, elapsedMs: active }]
        : [];
    },
  );
}

/** An observed range, not a statistical confidence interval or completion promise. */
export function runWorkEstimate(sample: RunWorkSample) {
  return estimateFromIntervals(sample, activeWorkIntervals(sample));
}

function estimateFromIntervals(
  sample: RunWorkSample,
  intervals: ReturnType<typeof activeWorkIntervals>,
) {
  if (
    intervals.length < 3 ||
    sample.total === null ||
    sample.processed >= sample.total ||
    sample.finished
  )
    return null;
  const secondsPerItem = intervals.map(
    ({ processed, elapsedMs }) => elapsedMs / processed / 1000,
  );
  const fastest = Math.min(...secondsPerItem);
  const slowest = Math.max(...secondsPerItem);
  const left = sample.total - sample.processed;
  return {
    lowerSeconds: left * fastest * 0.8,
    upperSeconds: left * slowest * 1.25,
    confidence:
      slowest / fastest > 3 || intervals.length < 6 ? "low" : "moderate",
    samples: intervals.length,
  };
}

/** Round outwards to avoid precision finer than the observed pace supports. */
export function formatRunWorkEstimate(
  estimate: NonNullable<ReturnType<typeof runWorkEstimate>>,
) {
  const unit =
    estimate.upperSeconds < 3600
      ? 60
      : estimate.upperSeconds < 172800
        ? 3600
        : 86400;
  const label = unit === 60 ? "min" : unit === 3600 ? "h" : "days";
  const lower = Math.floor(estimate.lowerSeconds / unit);
  const upper = Math.max(lower + 1, Math.ceil(estimate.upperSeconds / unit));
  const span =
    upper === 1
      ? "under 1"
      : lower < 1
        ? `up to ${upper}`
        : `${lower}–${upper}`;
  return `${span} ${label} of active work remaining · based on ${estimate.samples} progress intervals · excludes pauses`;
}

/** Shared wording for the live header and work report, using the recorded pace. */
export function formatRunWorkPhaseEstimate(
  phase: RunWorkPhase,
  sampledAtLabel: string,
): string | null {
  if (phase.finished || phase.state === "failed") return null;
  const range = runWorkEstimate(phase);
  if (
    phase.estimateState === "paused" ||
    phase.estimateState === "stale" ||
    phase.state === "paused"
  ) {
    const status =
      phase.estimateState === "paused" || phase.state === "paused"
        ? "Paused estimate"
        : "Stale estimate";
    const reason =
      phase.total === null
        ? "input total unknown"
        : "too few progress intervals";
    return `${status} · ${range ? formatRunWorkEstimate(range) : reason} · last progress ${sampledAtLabel}`;
  }
  return range && phase.state === "running"
    ? formatRunWorkEstimate(range)
    : null;
}

/** Statuses a Run reaches only after it ended; its last phase is finished, never paused. */
export const ENDED_RUN_STATUSES = [
  "needs_review",
  "completed",
  "cancelled",
  "failed",
  "dispatch_failed",
] as const;
export const runStatusEnded = (status: string) =>
  ENDED_RUN_STATUSES.some((ended) => ended === status);

/** Present a recorded sample consistently in list cells and live work snapshots. */
export function readRunWorkPhase(
  recorded: RunWorkSample,
  status: string,
  now: Date,
  waiting: boolean | RunWaitingOn | null = false,
): RunWorkPhase {
  const sample =
    runStatusEnded(status) &&
    !(
      status === "needs_review" &&
      typeof waiting === "object" &&
      waiting?.cause === "funding"
    )
      ? { ...recorded, finished: true }
      : recorded;
  const hold =
    typeof waiting === "object" && waiting !== null && !sample.finished
      ? waiting
      : null;
  const paused = status.startsWith("paused");
  const stale = now.getTime() - Date.parse(sample.sampledAt) > 120_000;
  const state =
    status === "failed" || status === "dispatch_failed"
      ? "failed"
      : sample.finished
        ? sample.failures
          ? "failed"
          : "completed"
        : paused
          ? "paused"
          : waiting ||
              sample.activity === "capacity" ||
              sample.activity === "retry"
            ? "waiting"
            : "running";
  const intervals = activeWorkIntervals(sample);
  const estimate = estimateFromIntervals(sample, intervals);
  let etaSeconds = null;
  if (
    estimate &&
    sample.total !== null &&
    (hold || (!stale && state === "running"))
  ) {
    const items = intervals.reduce((sum, i) => sum + i.processed, 0);
    const ms = intervals.reduce((sum, i) => sum + i.elapsedMs, 0);
    etaSeconds = Math.ceil(
      ((sample.total - sample.processed) * ms) / (1000 * items),
    );
  }
  return {
    ...sample,
    state,
    etaSeconds,
    resumesAt: hold?.until ?? null,
    estimateState:
      hold && estimate
        ? "paused"
        : sample.ratePerSecond === null
          ? null
          : paused
            ? "paused"
            : stale ||
                waiting ||
                sample.activity === "capacity" ||
                sample.activity === "retry"
              ? "stale"
              : "current",
  };
}
