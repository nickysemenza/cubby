export type DoRetryPlatform = {
  random(): number;
  wait(ms: number, signal?: AbortSignal): Promise<void>;
};

const defaultPlatform: DoRetryPlatform = {
  random: () => Math.random(),
  wait: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- relays the abort reason unchanged
        reject(signal.reason);
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- relays the abort reason unchanged
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
};

/**
 * Cloudflare DO best practice: retry only errors marked `retryable` and never
 * retry when the DO runtime signals `overloaded`.
 */
export function isRetryableDoError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const retryable = "retryable" in error ? error.retryable : undefined;
  const overloaded = "overloaded" in error ? error.overloaded : undefined;
  return retryable === true && overloaded !== true;
}

/** Full-jitter exponential backoff (`[0, min(maxDelayMs, baseDelayMs * 2^attempt))`). */
export function doJitterBackoffMs(
  attempt: number,
  baseDelayMs = 100,
  maxDelayMs = 5_000,
  random: () => number = defaultPlatform.random,
): number {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt));
  return Math.floor(Math.max(0, Math.min(0.999999, random())) * ceiling);
}

export async function retryDoCall<T>(
  operation: () => Promise<T>,
  options: {
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    signal?: AbortSignal;
    isRetryable?: (error: unknown) => boolean;
    platform?: DoRetryPlatform;
  } = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseDelayMs = options.baseDelayMs ?? 100;
  const maxDelayMs = options.maxDelayMs ?? 5_000;
  const isRetryable = options.isRetryable ?? isRetryableDoError;
  const platform = options.platform ?? defaultPlatform;

  let attempt = 0;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      attempt++;
      if (attempt >= maxAttempts || !isRetryable(error)) throw error;
      const delay = doJitterBackoffMs(
        attempt - 1,
        baseDelayMs,
        maxDelayMs,
        platform.random,
      );
      if (delay > 0) await platform.wait(delay, options.signal);
    }
  }
}
