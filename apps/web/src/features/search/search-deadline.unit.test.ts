import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { SearchDeadlineError, withSearchDeadline } from "./search-deadline";

afterEach(() => vi.useRealTimers());

describe("optional search deadline", () => {
  it("aborts a cooperative provider and reports incomplete at 6000 ms", async () => {
    vi.useFakeTimers();
    let providerSignal: AbortSignal | undefined;
    const task = withSearchDeadline(new AbortController().signal, (signal) => {
      providerSignal = signal;
      return new Promise<string>(() => {});
    });
    const outcome = task.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(providerSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(providerSignal?.aborted).toBe(true);
    expect(await outcome).toBeInstanceOf(SearchDeadlineError);
  });

  it("keeps a noncooperative late result from winning, without aborting shared work", async () => {
    vi.useFakeTimers();
    const shared = Promise.withResolvers<string>();
    const first = new AbortController();
    const abandoned = withSearchDeadline(
      first.signal,
      () => shared.promise,
    ).catch((error: unknown) => error);
    const active = withSearchDeadline(
      new AbortController().signal,
      () => shared.promise,
    );
    first.abort(new Error("superseded"));
    expect(((await abandoned) as Error).message).toBe("superseded");
    shared.resolve("shared result");
    expect(await active).toBe("shared result");
  });

  it("returns in-budget empty results and ignores late completion after timeout", async () => {
    vi.useFakeTimers();
    const early = withSearchDeadline(
      new AbortController().signal,
      async () => [],
    );
    expect(await early).toEqual([]);
    const response = Promise.withResolvers<string>();
    const late = withSearchDeadline(
      new AbortController().signal,
      () => response.promise,
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await late).toBeInstanceOf(SearchDeadlineError);
    response.resolve("too late");
    await Promise.resolve();
  });
});
