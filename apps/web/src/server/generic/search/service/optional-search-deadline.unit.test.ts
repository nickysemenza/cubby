import { expect, it, vi } from "vite-plus/test";

import { withOptionalSearchDeadline } from "./optional-search-deadline";

it("returns typed unavailable on the server deadline even for noncooperative work", async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    let workSignal: AbortSignal | undefined;
    const work = Promise.withResolvers<{ status: "ready"; results: never[] }>();
    const result = withOptionalSearchDeadline(
      controller.signal,
      (signal) => {
        workSignal = signal;
        return work.promise;
      },
      { status: "unavailable" as const, results: [] },
    );
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(result).resolves.toEqual({
      status: "unavailable",
      results: [],
    });
    expect(workSignal?.aborted).toBe(true);
    expect(controller.signal.aborted).toBe(false);
    work.resolve({ status: "ready", results: [] });
  } finally {
    vi.useRealTimers();
  }
});

it("propagates caller cancellation without reporting a timeout", async () => {
  const controller = new AbortController();
  const reason = new Error("caller left");
  const result = withOptionalSearchDeadline(
    controller.signal,
    () => new Promise<never>(() => {}),
    { status: "unavailable" as const, groups: [] },
  );
  controller.abort(reason);
  await expect(result).rejects.toBe(reason);
});
