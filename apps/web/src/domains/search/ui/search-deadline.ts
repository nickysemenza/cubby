/** Bounds each optional lane from dispatch, including transport and queue time. */
const SEARCH_LANE_DEADLINE_MS = 6_000;
export const SEARCH_DEADLINE_LABEL = `${SEARCH_LANE_DEADLINE_MS / 1_000} seconds`;

export class SearchDeadlineError extends Error {
  constructor() {
    super(`Search did not finish within ${SEARCH_DEADLINE_LABEL}.`);
    this.name = "SearchDeadlineError";
  }
}

/** Abort reasons are Errors in practice (DOMException, SearchDeadlineError). */
function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new Error("Search was aborted.", { cause: reason });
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
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(abortReason(combined));
      combined.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(
        () => controller.abort(new SearchDeadlineError()),
        SEARCH_LANE_DEADLINE_MS,
      );
    });
    return await Promise.race([run(combined), aborted]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) combined.removeEventListener("abort", onAbort);
  }
}
