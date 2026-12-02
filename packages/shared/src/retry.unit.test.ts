import { describe, expect, it, vi } from "vitest";

import { renewEvery, retryAfterMs, retryWithBackoff, sleep } from "./retry";

describe("retryWithBackoff", () => {
  it("retries until delayFor stops and returns the last success", async () => {
    const waits: number[] = [];
    const result = await retryWithBackoff(async (attempt) => attempt, {
      delayFor: (outcome, attempt) =>
        outcome.ok && outcome.value < 2 ? 100 * (attempt + 1) : null,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(result).toBe(2);
    expect(waits).toEqual([100, 200]);
  });

  it("rethrows the original error once delayFor stops", async () => {
    const boom = new Error("boom");
    await expect(
      retryWithBackoff(
        async () => {
          throw boom;
        },
        { delayFor: () => null },
      ),
    ).rejects.toBe(boom);
  });

  it("retries a thrown error when delayFor asks for it", async () => {
    let calls = 0;
    const result = await retryWithBackoff(
      async () => {
        calls += 1;
        if (calls < 3) throw new Error("transient");
        return "done";
      },
      {
        delayFor: (outcome) => (outcome.ok ? null : 0),
        sleep: async () => {},
      },
    );
    expect(result).toBe("done");
    expect(calls).toBe(3);
  });
});

describe("renewEvery", () => {
  it("renews once a slow renewal settles, and stopping drops the pending tick", async () => {
    vi.useFakeTimers();
    try {
      const settle: (() => void)[] = [];
      const renew = vi.fn(
        () => new Promise<void>((resolve) => settle.push(resolve)),
      );
      const stop = renewEvery(1_000, renew);
      await vi.advanceTimersByTimeAsync(3_500);
      expect(renew).toHaveBeenCalledTimes(1);
      settle[0]!();
      await vi.advanceTimersByTimeAsync(0);
      expect(renew).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1_000);
      const stopped = stop();
      settle[1]!();
      await stopped;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(renew).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sleep", () => {
  it("rejects with the abort reason instead of resolving", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const pending = sleep(10_000, controller.signal);
      controller.abort(new Error("deadline"));
      await expect(pending).rejects.toThrow("deadline");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("retryAfterMs", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");

  it("reads delay-seconds and HTTP-dates and rejects anything else", () => {
    expect(retryAfterMs("2", now)).toBe(2_000);
    expect(retryAfterMs("Thu, 01 Jan 2026 00:00:05 GMT", now)).toBe(5_000);
    expect(retryAfterMs("-40", now)).toBeNull();
    expect(retryAfterMs("9".repeat(400), now)).toBeNull();
    expect(retryAfterMs("1.5", now)).toBeNull();
  });
});
