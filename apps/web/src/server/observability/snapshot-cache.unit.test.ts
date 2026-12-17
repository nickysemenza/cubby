import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { runWithExecutionCtx, setCfEnv } from "~/server/cf-env";
import { DatabaseFreshnessFake } from "~/server/testing/database-freshness";

import { readWithNightSnapshot } from "./snapshot-cache";
afterEach(() => {
  vi.useRealTimers();
  setCfEnv(undefined);
});
it("serves cold and dirty nights without computing, and refreshes expired or forced daytime reads", async () => {
  vi.useFakeTimers();
  const owner = new DatabaseFreshnessFake();
  setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
  const schema = z.object({ count: z.int() });
  const compute = vi.fn(async () => ({ count: 1, cursor: "synthetic-secret" }));
  const read = (force = false) =>
    readWithNightSnapshot("sources", schema, compute, force);
  vi.setSystemTime(new Date("2026-12-04T07:00:00Z"));
  expect(await read(true)).toMatchObject({
    data: null,
    meta: { nightMode: true, fromCache: true, computedAt: null },
  });
  expect(compute).not.toHaveBeenCalled();
  vi.setSystemTime(new Date("2026-12-04T15:00:00Z"));
  expect((await read()).meta.fromCache).toBe(false);
  expect((await owner.readObservabilitySnapshot("sources"))?.payload).toBe(
    '{"count":1}',
  );
  vi.advanceTimersByTime(299999);
  expect((await read()).meta.fromCache).toBe(true);
  vi.advanceTimersByTime(1);
  expect((await read()).meta.fromCache).toBe(false);
  expect((await read(true)).meta.fromCache).toBe(false);
  await owner.markObservabilitySnapshotDirty();
  expect((await read()).meta.fromCache).toBe(false);
  await owner.markObservabilitySnapshotDirty();
  vi.setSystemTime(new Date("2026-12-05T07:00:00Z"));
  expect(await read(true)).toMatchObject({
    data: { count: 1 },
    meta: {
      nightMode: true,
      fromCache: true,
      quietHoursUntil: "2026-12-05T15:00:00.000Z",
    },
  });
  expect(compute).toHaveBeenCalledTimes(4);
});

it("returns stale snapshots while one daytime refresh is running", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-04T18:00:00Z"));
  const owner = new DatabaseFreshnessFake();
  setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
  const refresh = Promise.withResolvers<{ count: number }>();
  const compute = vi.fn(() => refresh.promise);
  const waitUntil = vi.fn<(task: Promise<unknown>) => void>();
  const read = (force = false) =>
    runWithExecutionCtx({ waitUntil }, () =>
      readWithNightSnapshot(
        "quality",
        z.object({ count: z.int() }),
        compute,
        force,
        true,
      ),
    );
  const computedAt = new Date().toISOString();
  await owner.writeObservabilitySnapshot(
    "quality",
    1,
    '{"count":1}',
    computedAt,
  );
  expect(await read()).toMatchObject({
    data: { count: 1 },
    meta: { computedAt, fromCache: true },
  });
  expect(compute).not.toHaveBeenCalled();

  vi.advanceTimersByTime(300_001);
  const results = await Promise.all([read(), read()]);
  for (const result of results)
    expect(result).toMatchObject({
      data: { count: 1 },
      meta: { computedAt, stale: true, fromCache: true },
    });
  expect(compute).toHaveBeenCalledTimes(1);
  expect(waitUntil).toHaveBeenCalledTimes(1);
  refresh.resolve({ count: 2 });
  await waitUntil.mock.calls[0]?.[0];
  expect((await read()).data).toEqual({ count: 2 });

  await owner.markObservabilitySnapshotDirty();
  vi.setSystemTime(new Date("2026-12-05T07:00:00Z"));
  expect(await read()).toMatchObject({
    data: { count: 2 },
    meta: { nightMode: true, stale: true, fromCache: true },
  });
  expect(compute).toHaveBeenCalledTimes(1);
  expect(waitUntil).toHaveBeenCalledTimes(1);

  vi.setSystemTime(new Date("2026-12-05T15:00:00Z"));
  compute.mockResolvedValueOnce({ count: 3 });
  expect(await read(true)).toMatchObject({
    data: { count: 3 },
    meta: { fromCache: false },
  });
  await waitUntil.mock.calls[1]?.[0];
  expect((await read()).data).toEqual({ count: 3 });
});

it("marks dirty night results stale even when current data was requested", async () => {
  vi.useFakeTimers();
  const owner = new DatabaseFreshnessFake();
  setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
  vi.setSystemTime(new Date("2026-12-04T07:00:00Z"));
  await owner.writeObservabilitySnapshot(
    "quality",
    1,
    '{"count":7}',
    new Date().toISOString(),
  );
  await owner.markObservabilitySnapshotDirty();
  const compute = vi.fn(async () => ({ count: 8 }));
  const read = () =>
    readWithNightSnapshot("quality", z.object({ count: z.int() }), compute);
  expect(await read()).toMatchObject({
    data: { count: 7 },
    meta: { stale: true, nightMode: true },
  });
  expect(compute).not.toHaveBeenCalled();
  vi.setSystemTime(new Date("2026-12-04T15:00:00Z"));
  expect(await read()).toMatchObject({
    data: { count: 8 },
    meta: { fromCache: false },
  });
});
