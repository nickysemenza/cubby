/** How long derived recompute work may wait before it reads as slow or stuck. */
const MINUTE_MS = 60_000;
/** A captured write waiting this long means the drain is falling behind. */
export const DRAIN_LAG_WARNING_MS = 2 * MINUTE_MS;
/** A captured write waiting this long means the drain has stopped. */
export const DRAIN_LAG_ERROR_MS = 15 * MINUTE_MS;
/** A sweep request waiting this long is slow: a full sweep pages every record. */
export const SWEEP_WARNING_MS = 30 * MINUTE_MS;
/** A sweep request waiting this long is stuck. */
export const SWEEP_ERROR_MS = 120 * MINUTE_MS;
/**
 * A sweep request this old with no chain running for its target was dropped
 * (the chain failed past its retries), so the drain requests it again.
 */
export const SWEEP_RECOVERY_MS = 10 * MINUTE_MS;

/** `42s`, `7m`, `2h 5m`: how long something has waited. */
export function formatWait(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
