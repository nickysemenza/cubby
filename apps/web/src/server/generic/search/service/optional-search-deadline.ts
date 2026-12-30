export function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Related search timed out");
}

export function raceWithSignal<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    // SILENT: prevent unhandled rejection if aborted background work later fails.
    work.catch(() => undefined);
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      // SILENT: prevent unhandled rejection if aborted background work later fails.
      work.catch(() => undefined);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- propagates the original rejection unchanged
        reject(error);
      },
    );
  });
}

/** Bound optional work without confusing our deadline with caller cancellation. */
export async function withOptionalSearchDeadline<T, U>(
  request: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
  unavailable: U,
): Promise<T | U> {
  request.throwIfAborted();
  const deadline = new AbortController();
  const signal = AbortSignal.any([request, deadline.signal]);
  const timer = setTimeout(
    () => deadline.abort(new Error("Search timed out.")),
    6_000,
  );
  try {
    return await raceWithSignal(run(signal), signal);
  } catch (error) {
    if (request.aborted) throw request.reason;
    if (deadline.signal.aborted) return unavailable;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
