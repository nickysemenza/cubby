import type { RunHealth } from "@cubby/schemas/run-health";

/** Visible Run details refresh only while work is active. */
export function runPollInterval(
  run: { status: string } | undefined,
  interval: number,
): number | false {
  return run?.status === "running" ? interval : false;
}

/** A Run that is moving refreshes quickly. */
export const PROGRESSING_POLL_MS = 3_000;
/** A waiting, held, stalled or needs-you Run changes on a timer or a member, not each second. */
export const PARKED_POLL_MS = 30_000;

/**
 * The Run detail cadence from its health verdict: every 3s while it
 * progresses, every 30s while it waits, is held, stalls or needs you, and
 * never once it has ended. A Run whose health has not loaded yet uses the
 * slow cadence until its first read lands.
 */
export function runHealthPollInterval(
  health: Pick<RunHealth, "verdict"> | undefined,
): number | false {
  if (!health) return PARKED_POLL_MS;
  if (health.verdict === "ended") return false;
  return health.verdict === "progressing"
    ? PROGRESSING_POLL_MS
    : PARKED_POLL_MS;
}
