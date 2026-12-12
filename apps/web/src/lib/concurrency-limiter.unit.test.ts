import { sleep } from "@cubby/shared/retry";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createConcurrencyLimiter,
  mapConcurrently,
  settleConcurrently,
} from "./concurrency-limiter";

describe("page suggestion scheduler", () => {
  it("starts four rows concurrently, fills released slots, and removes obsolete queued work", async () => {
    const scheduler = createConcurrencyLimiter(4);
    const controllers = Array.from({ length: 65 }, () => new AbortController());
    const releases: Array<() => void> = [];
    const started: number[] = [];
    const work = controllers.map((controller, index) =>
      scheduler.run(async () => {
        started.push(index);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return index;
      }, controller.signal),
    );
    const settled = Promise.allSettled(work);
    await vi.waitFor(() => expect(started).toHaveLength(4));
    controllers[40]!.abort();
    releases.shift()!();
    await vi.waitFor(() => expect(started).toHaveLength(5));
    expect(started).not.toContain(40);
    while (started.length < 64) {
      releases.splice(0).forEach((release) => release());
      await sleep(0);
    }
    releases.splice(0).forEach((release) => release());
    const results = await settled;
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(64);
    expect(results[40]).toMatchObject({
      status: "rejected",
      reason: { name: "AbortError" },
    });
  });

  it("a failed row releases its slot for the next request", async () => {
    const scheduler = createConcurrencyLimiter(1);
    const signal = new AbortController().signal;
    const first = scheduler.run(async () => {
      throw new Error("unavailable");
    }, signal);
    const second = scheduler.run(async () => "next", signal);
    await expect(first).rejects.toThrow("unavailable");
    await expect(second).resolves.toBe("next");
  });
});

describe("mapConcurrently", () => {
  // Failure mode: one failed item rejects at once while its siblings keep
  // dequeuing, so work runs after the caller's database scope has closed.
  it("stops starting items after a failure and settles started ones first", async () => {
    const started: number[] = [];
    const finished: number[] = [];
    const run = mapConcurrently([0, 1, 2, 3, 4, 5], 2, async (item) => {
      started.push(item);
      if (item === 0) throw new Error("synthetic failure");
      await sleep(10);
      finished.push(item);
    });
    await expect(run).rejects.toThrow("synthetic failure");
    const finishedBeforeRejection = [...finished];
    await sleep(20);
    expect(started).toEqual([0, 1]);
    expect(finishedBeforeRejection).toEqual([1]);
  });
});

describe("settleConcurrently", () => {
  it("keeps results positional when items finish out of order", async () => {
    const delays = [15, 1, 8, 3];
    const results = await settleConcurrently(
      delays,
      3,
      async (delay, index) => {
        await sleep(delay);
        return index;
      },
    );
    expect(results).toEqual(
      delays.map((_, index) => ({ ok: true, value: index })),
    );
  });

  it("turns one item's error into its own result with the raw message", async () => {
    const results = await settleConcurrently(["a", "b"], 3, async (item) => {
      if (item === "b") throw new Error('duplicate key value violates "uq"');
      return item;
    });
    expect(results).toEqual([
      { ok: true, value: "a" },
      { ok: false, message: 'duplicate key value violates "uq"' },
    ]);
  });

  it("reports each item as it settles, in finish order", async () => {
    const order: number[] = [];
    await settleConcurrently(
      [10, 1],
      3,
      async (delay) => {
        await sleep(delay);
      },
      (index) => order.push(index),
    );
    expect(order).toEqual([1, 0]);
  });

  it("never runs more items at once than its limit", async () => {
    let active = 0;
    let peak = 0;
    await settleConcurrently(
      Array.from({ length: 10 }, (_, index) => index),
      3,
      async () => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(2);
        active -= 1;
      },
    );
    expect(peak).toBe(3);
  });
});
