import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { setCfEnv } from "~/server/cf-env";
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

it("serves a dirty or expired quality snapshot immediately only for an opted-in read", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-04T18:00:00Z"));
  const owner = new DatabaseFreshnessFake();
  setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
  const compute = vi.fn(async () => ({ count: 2 }));
  const read = (force = false, prefer = true) =>
    readWithNightSnapshot(
      "quality",
      z.object({ count: z.int() }),
      compute,
      force,
      prefer,
    );
  await owner.writeObservabilitySnapshot(
    "quality",
    1,
    '{"count":1}',
    new Date().toISOString(),
  );
  vi.advanceTimersByTime(300001);
  expect(await read()).toMatchObject({
    data: { count: 1 },
    meta: { stale: true, fromCache: true },
  });
  expect(compute).not.toHaveBeenCalled();
  expect((await read(true)).meta.fromCache).toBe(false);
  await owner.markObservabilitySnapshotDirty();
  expect((await read()).meta.stale).toBe(true);
  expect((await read(false, false)).meta.fromCache).toBe(false);
  expect(compute).toHaveBeenCalledTimes(2);
});
