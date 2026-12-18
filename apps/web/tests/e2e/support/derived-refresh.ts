import type { Database } from "~/server/db";

/** Local browser runtimes settle the frontier without the scheduled dispatcher. */
export async function withDerivedRefresh<T>(
  db: Database,
  run: () => Promise<T>,
): Promise<T> {
  const { drainDerivedRefreshFrontier } =
    await import("~/server/testing/derived-refresh");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  const pump = (async () => {
    while (!controller.signal.aborted) {
      await drainDerivedRefreshFrontier(db, 1_000, controller.signal);
      if (!controller.signal.aborted)
        await new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, 100);
        });
    }
  })();
  // Observe failures immediately; teardown still propagates them.
  void pump.catch(() => {});
  const outcome = await run().then(
    (value) => ({ kind: "success" as const, value }),
    (error: unknown) => ({ kind: "failure" as const, error }),
  );
  controller.abort();
  clearTimeout(timer);
  wake?.();
  const errors: unknown[] = outcome.kind === "failure" ? [outcome.error] : [];
  try {
    await pump;
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(errors, "Journey or derived refresh failed", {
      cause: errors[0],
    });
  if (outcome.kind === "failure") throw outcome.error;
  return outcome.value;
}
