import { describe, expect, it } from "vite-plus/test";

import { streamBulk, streamCoordinator } from "./bulk-stream";

describe("streamBulk", () => {
  it("preserves input order across bounded windows and supports window cadence", async () => {
    const events: unknown[] = [];
    for await (const event of streamBulk({
      items: [1, 2, 3],
      concurrency: 2,
      progressCadence: "window",
      onItemError: "stop",
      runItem: async (item) => item * 10,
      finalize: ({ succeeded }) => succeeded.map((entry) => entry.result),
    })) {
      events.push(event);
    }
    expect(events).toEqual([
      { type: "progress", done: 0, total: 3 },
      { type: "progress", done: 2, total: 3 },
      { type: "progress", done: 3, total: 3 },
      { type: "done", result: [10, 20, 30] },
    ]);
  });

  it("finalizes committed work on early close without starting later windows", async () => {
    const started: number[] = [];
    let finalizedIds: number[] = [];
    const stream = streamBulk({
      items: [1, 2, 3, 4],
      concurrency: 2,
      onItemError: "continue",
      runItem: async (item) => {
        started.push(item);
        return item;
      },
      progress: (value) => value,
      finalize: ({ succeeded }) => {
        finalizedIds = succeeded.map((entry) => entry.result);
        return finalizedIds.length;
      },
    });
    expect((await stream.next()).value).toEqual({
      type: "progress",
      done: 0,
      total: 4,
    });
    expect((await stream.next()).value).toEqual({
      type: "progress",
      done: 1,
      total: 4,
      item: 1,
    });
    await stream.return();
    expect(started).toEqual([1, 2]);
    expect(finalizedIds).toEqual([1, 2]);
  });

  it("records per-item errors under continue and stops with finalization under stop", async () => {
    type Tick = { ok: true; value: number } | { ok: false; item: number };
    const continueEvents: unknown[] = [];
    for await (const event of streamBulk<
      number,
      number,
      Tick,
      { ok: number; failed: number }
    >({
      items: [1, 2],
      onItemError: "continue",
      runItem: async (item) => {
        if (item === 1) throw new Error("boom");
        return item;
      },
      progress: (value) => ({ ok: true as const, value }),
      errorProgress: (_error, item) => ({ ok: false as const, item }),
      finalize: ({ succeeded, failed }) => ({
        ok: succeeded.length,
        failed: failed.length,
      }),
    })) {
      continueEvents.push(event);
    }
    expect(continueEvents).toEqual([
      { type: "progress", done: 0, total: 2 },
      { type: "progress", done: 1, total: 2, item: { ok: false, item: 1 } },
      { type: "progress", done: 2, total: 2, item: { ok: true, value: 2 } },
      { type: "done", result: { ok: 1, failed: 1 } },
    ]);

    let finalizedCount = 0;
    const stopStream = streamBulk({
      items: [1, 2, 3],
      concurrency: 2,
      onItemError: "stop",
      runItem: async (item) => {
        if (item === 2) throw new Error("stop-here");
        return item;
      },
      finalize: ({ succeeded }) => {
        finalizedCount = succeeded.length;
      },
    });
    await stopStream.next();
    await expect(stopStream.next()).rejects.toThrow("stop-here");
    expect(finalizedCount).toBe(1);
  });
});

describe("streamCoordinator", () => {
  it("skips commit when closed after the selection tick and emits completion progress otherwise", async () => {
    let committed = false;
    const closed = streamCoordinator({
      select: async () => ["a", "b"],
      total: (items) => items.length,
      commit: async (items) => {
        committed = true;
        return { count: items.length };
      },
    });
    expect((await closed.next()).value).toEqual({
      type: "progress",
      done: 0,
      total: 2,
    });
    await closed.return();
    expect(committed).toBe(false);

    const events: unknown[] = [];
    for await (const event of streamCoordinator({
      select: async () => ["a", "b"],
      total: (items) => items.length,
      commit: async (items) => ({ enqueued: items.length }),
      completionProgress: (items, result) => ({
        done: result.enqueued,
        total: items.length,
      }),
    })) {
      events.push(event);
    }
    expect(events).toEqual([
      { type: "progress", done: 0, total: 2 },
      { type: "progress", done: 2, total: 2 },
      { type: "done", result: { enqueued: 2 } },
    ]);
  });
});
