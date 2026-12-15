import { raceWithSignal } from "./search.service";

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
