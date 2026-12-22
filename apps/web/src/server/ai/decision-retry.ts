import { retryAfterMs } from "~/lib/retry";

import { DECISION_DEADLINE_MS } from "./policy/decision-deadline";

const DECISION_MAX_ATTEMPTS = 3;

/** Wait before re-sending a throttled request, or `null` to stop. `attempt` is one-based. */
export function decisionRetryDelay(
  response: Response,
  attempt: number,
  elapsedMs: number,
): number | null {
  if (response.status !== 429 || attempt >= DECISION_MAX_ATTEMPTS) return null;
  // Spread a throttled table's retries out instead of replaying its burst.
  const backoff = 500 * 2 ** (attempt - 1) * (1 + Math.random());
  const delayMs = Math.max(
    backoff,
    retryAfterMs(response.headers.get("retry-after")) ?? 0,
  );
  return elapsedMs + delayMs < DECISION_DEADLINE_MS ? delayMs : null;
}
