/** Resolve after `ms`; reject with `signal.reason` if the signal aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Milliseconds until an HTTP `Retry-After` value allows another request:
 * delay-seconds or an HTTP-date, negative for a past date, null when absent
 * or neither. Each caller owns its default and bounds.
 */
export function retryAfterMs(
  header: string | null | undefined,
  now = Date.now(),
): number | null {
  const value = header?.trim();
  if (!value) return null;
  if (/^\d+$/u.test(value)) {
    const ms = Number(value) * 1_000;
    return Number.isFinite(ms) ? ms : null;
  }
  // An HTTP-date starts with a day name. Date.parse reads numeric strings
  // such as "-40" as calendar years, which would persist decades-long
  // cooldowns.
  if (!/^[A-Za-z]/u.test(value)) return null;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : date - now;
}

/** What one attempt produced, handed to `delayFor` to decide on a retry. */
type RetryOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

export interface RetryOptions<T> {
  /**
   * Milliseconds to wait before the next attempt, or `null` to stop: a stopped
   * success is returned and a stopped failure is rethrown. `attempt` is the
   * zero-based index of the attempt that just finished, so the call that
   * allows N attempts returns `null` once `attempt >= N - 1`.
   */
  delayFor: (outcome: RetryOutcome<T>, attempt: number) => number | null;
  /** Aborts the wait between attempts (the attempt itself owns its own signal). */
  signal?: AbortSignal;
  /** Injected by tests that must not really wait. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Run `run` until `delayFor` says stop. The policy (which status or error is
 * transient, how long to wait, how many attempts) stays with the caller; this
 * owns only the loop, so Gmail's HTTP statuses and a throttled Vectorize write
 * share one implementation.
 */
export async function retryWithBackoff<T>(
  run: (attempt: number) => Promise<T>,
  options: RetryOptions<T>,
): Promise<T> {
  const wait = options.sleep ?? sleep;
  for (let attempt = 0; ; attempt += 1) {
    let outcome: RetryOutcome<T>;
    try {
      outcome = { ok: true, value: await run(attempt) };
    } catch (error) {
      outcome = { ok: false, error };
    }
    const delayMs = options.delayFor(outcome, attempt);
    if (delayMs === null) {
      if (outcome.ok) return outcome.value;
      throw outcome.error;
    }
    await wait(delayMs, options.signal);
  }
}

export interface PollUntilOptions {
  /** Names the wait in the timeout error. */
  label: string;
  timeoutMs?: number;
  intervalMs?: number;
  /** Checked before every attempt; true abandons the wait. */
  aborted?: () => boolean;
  /** Treat a throw from `read` as "not ready yet" instead of failing the wait. */
  retryOnError?: boolean;
  signal?: AbortSignal;
  /** Injected by tests that must not really wait. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Re-run `read` until it returns a value other than `undefined`, then return
 * it. A throw fails the wait unless `retryOnError` is set; the last throw rides
 * on the timeout error's `cause`. The one deadline loop for server, scripts,
 * and tooling waits.
 */
export async function pollUntil<T>(
  read: () => Promise<T | undefined> | T | undefined,
  {
    label,
    timeoutMs = 60_000,
    intervalMs = 250,
    aborted = () => false,
    retryOnError = false,
    signal,
    sleep: wait = sleep,
  }: PollUntilOptions,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let failure: unknown;
  while (Date.now() < deadline) {
    if (aborted()) throw new Error(`${label} wait aborted`);
    try {
      const value = await read();
      if (value !== undefined) return value;
      failure = undefined;
    } catch (error) {
      if (!retryOnError) throw error;
      failure = error;
    }
    await wait(intervalMs, signal);
  }
  throw new Error(`Timed out waiting for ${label}`, { cause: failure });
}

/**
 * Call `renew` every `everyMs` until the returned stop is awaited. Renewals
 * never overlap: ticks during a renewal collapse into one that runs as soon as
 * it settles, so a slow renewal cannot push the next past the lease. Stopping
 * drops that pending tick and waits for the renewal in flight.
 */
export function renewEvery(
  everyMs: number,
  renew: () => Promise<boolean | void>,
): () => Promise<void> {
  let inFlight: Promise<void> | undefined;
  let pending = false;
  const tick = () => {
    if (inFlight) {
      pending = true;
      return;
    }
    inFlight = renew()
      .then(
        () => undefined,
        () => {
          // SILENT: a failed renewal lets the lease lapse; its owner's fence
          // or expiry settles the work.
        },
      )
      .finally(() => {
        inFlight = undefined;
        if (pending) {
          pending = false;
          tick();
        }
      });
  };
  const timer = setInterval(tick, everyMs);
  return async () => {
    clearInterval(timer);
    pending = false;
    await inFlight;
  };
}
