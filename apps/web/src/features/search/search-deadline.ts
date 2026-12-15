/** Bounds each optional lane from dispatch, including transport and queue time. */
const SEARCH_LANE_DEADLINE_MS = 6_000;

export class SearchDeadlineError extends Error {
  constructor() {
    super("Search did not finish within 6 seconds.");
    this.name = "SearchDeadlineError";
  }
}

export async function withSearchDeadline<T>(
  signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(combined.reason);
      if (combined.aborted) onAbort();
      else combined.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(
        () => controller.abort(new SearchDeadlineError()),
        SEARCH_LANE_DEADLINE_MS,
      );
    });
    combined.throwIfAborted();
    return await Promise.race([run(combined), aborted]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) combined.removeEventListener("abort", onAbort);
  }
}
