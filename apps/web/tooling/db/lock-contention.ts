import { retryWithBackoff } from "../../src/lib/retry.ts";

/** A lock wait that timed out, or a deadlock Postgres broke by aborting this statement. */
const LOCK_CONTENTION_CODES = new Set(["55P03", "40P01"]);
/** About two minutes against live writers, then the deployment stops, fail closed. */
const LOCK_RETRIES = 30;

/**
 * Retry only after PostgreSQL has rolled back the entire pending chain.
 */
export const isLockContention = (error: unknown) => {
  // Drizzle wraps the driver's error as its cause.
  for (let cause = error; cause instanceof Error; cause = cause.cause)
    if ("code" in cause && LOCK_CONTENTION_CODES.has(String(cause.code)))
      return true;
  return false;
};

export const retryingLockContention = <T>(
  statement: () => Promise<T>,
  { retries = LOCK_RETRIES, delayMs = 1_000 } = {},
): Promise<T> =>
  retryWithBackoff(statement, {
    delayFor: (outcome, attempt) =>
      outcome.ok || attempt >= retries || !isLockContention(outcome.error)
        ? null
        : delayMs,
  });
