import { describe, expect, it, vi } from "vite-plus/test";

import { doJitterBackoffMs, isRetryableDoError, retryDoCall } from "./do-retry";

describe("do-retry", () => {
  it("retries only errors marked retryable and not overloaded", () => {
    expect(isRetryableDoError({ retryable: true })).toBe(true);
    expect(isRetryableDoError({ retryable: true, overloaded: false })).toBe(
      true,
    );
    expect(isRetryableDoError({ retryable: true, overloaded: true })).toBe(
      false,
    );
    expect(isRetryableDoError({ retryable: false })).toBe(false);
    expect(isRetryableDoError(new Error("plain"))).toBe(false);
    expect(isRetryableDoError(null)).toBe(false);
  });

  it("caps jittered exponential backoff", () => {
    expect(doJitterBackoffMs(0, 100, 5_000, () => 0.5)).toBe(50);
    expect(doJitterBackoffMs(2, 100, 5_000, () => 0.5)).toBe(200);
    expect(doJitterBackoffMs(10, 100, 500, () => 0.99)).toBe(495);
  });

  it("retries retryable DO failures up to maxAttempts and stops immediately on overloaded", async () => {
    const waits: number[] = [];
    const platform = {
      random: () => 0.5,
      wait: async (ms: number) => {
        waits.push(ms);
      },
    };
    const flaky = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(
        Object.assign(new Error("transient"), { retryable: true }),
      )
      .mockResolvedValueOnce("ok");

    await expect(
      retryDoCall(flaky, { maxAttempts: 3, baseDelayMs: 100, platform }),
    ).resolves.toBe("ok");
    expect(flaky).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([50]);

    const overloaded = vi.fn<() => Promise<string>>().mockRejectedValue(
      Object.assign(new Error("overloaded"), {
        retryable: true,
        overloaded: true,
      }),
    );
    await expect(
      retryDoCall(overloaded, { maxAttempts: 3, platform }),
    ).rejects.toThrow("overloaded");
    expect(overloaded).toHaveBeenCalledTimes(1);
  });
});
