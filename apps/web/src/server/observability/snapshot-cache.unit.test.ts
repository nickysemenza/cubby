import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { runWithExecutionCtx, setCfEnv } from "~/server/cf-env";
import { db as strongDb } from "~/server/db";
import * as repositoryAccess from "~/server/db/repository-access.boundary";
import { DatabaseFreshnessFake } from "~/server/testing/database-freshness";

import {
  readLiveWithNightSnapshot,
  readWithNightSnapshot,
  writeNightSnapshot,
} from "./snapshot-cache";
afterEach(() => {
  vi.restoreAllMocks();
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
  const scheduleRefresh = vi.fn(async () => {});
  const readOnly = await readWithNightSnapshot(
    "quality",
    z.object({ count: z.int() }),
    async () => ({ count: 99 }),
    false,
    true,
    undefined,
    { readOnly: true, scheduleRefresh },
  );
  expect(readOnly).toMatchObject({
    data: { count: 99 },
    meta: { fromCache: false },
  });
  expect(scheduleRefresh).not.toHaveBeenCalled();
  expect(
    (await owner.readObservabilitySnapshot("quality", true))?.payload,
  ).toBe('{"count":1}');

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

function createFakeSnapshotStore(
  initial?: {
    version: number;
    payload: unknown;
    computedAt: Date;
    dirty: boolean;
  } | null,
) {
  let row = initial ?? null;
  type SnapshotWrite = NonNullable<typeof row> & { key: string };
  const writes: SnapshotWrite[] = [];
  const client = fromPartial<repositoryAccess.RepositoryQueryClient>({
    select: () =>
      fromPartial({
        from: () => ({
          where: () => ({
            limit: async () => (row ? [row] : []),
          }),
        }),
      }),
    insert: () =>
      fromPartial({
        values: (entry: SnapshotWrite) => ({
          onConflictDoUpdate: async () => {
            writes.push(entry);
            row = entry;
          },
        }),
      }),
  });
  return {
    client,
    writes,
    setRow: (next: typeof row) => {
      row = next;
    },
  };
}

it("prefers the fresher DO copy when Postgres holds a stale row, and prefers Postgres when Postgres is fresher", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-04T18:10:00Z"));
  const owner = new DatabaseFreshnessFake();
  setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
  const olderAt = new Date("2026-12-04T18:06:00Z");
  const newerAt = new Date("2026-12-04T18:09:00Z");
  const store = createFakeSnapshotStore({
    version: 1,
    payload: { count: 10 },
    computedAt: olderAt,
    dirty: false,
  });
  vi.spyOn(repositoryAccess, "repositoryQueries").mockReturnValue(store.client);
  await owner.writeObservabilitySnapshot(
    "dashboard-counts",
    1,
    '{"count":20}',
    newerAt.toISOString(),
  );
  const compute = vi.fn(async () => ({ count: 99 }));

  const doWins = await readWithNightSnapshot(
    "dashboard-counts",
    z.object({ count: z.int() }),
    compute,
    false,
    true,
    strongDb,
  );
  expect(doWins).toMatchObject({
    data: { count: 20 },
    meta: { computedAt: newerAt.toISOString(), fromCache: true },
  });
  expect(compute).not.toHaveBeenCalled();

  const newestAt = new Date("2026-12-04T18:09:30Z");
  store.setRow({
    version: 1,
    payload: { count: 30 },
    computedAt: newestAt,
    dirty: false,
  });

  const pgWins = await readWithNightSnapshot(
    "dashboard-counts",
    z.object({ count: z.int() }),
    compute,
    false,
    true,
    strongDb,
  );
  expect(pgWins).toMatchObject({
    data: { count: 30 },
    meta: { computedAt: newestAt.toISOString(), fromCache: true },
  });
  expect(compute).not.toHaveBeenCalled();
});

it.each([
  { version: 1, payload: '{"count":"invalid"}' },
  { version: 2, payload: '{"count":20}' },
])(
  "serves the valid older Postgres snapshot during daytime when the newer DO copy is unusable, and skips Postgres at night",
  async ({ version, payload }) => {
    vi.useFakeTimers();
    const owner = new DatabaseFreshnessFake();
    setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
    const olderAt = new Date("2026-12-04T18:06:00Z");
    const store = createFakeSnapshotStore({
      version: 1,
      payload: { count: 10 },
      computedAt: olderAt,
      dirty: false,
    });
    const repoSpy = vi
      .spyOn(repositoryAccess, "repositoryQueries")
      .mockReturnValue(store.client);
    await owner.writeObservabilitySnapshot(
      "dashboard-counts",
      version,
      payload,
      "2026-12-04T18:08:00Z",
    );
    const compute = vi.fn(async () => ({ count: 99 }));

    // Daytime: falls back to durable Postgres snapshot without recomputing.
    vi.setSystemTime(new Date("2026-12-04T18:10:00Z"));
    const daytime = await readWithNightSnapshot(
      "dashboard-counts",
      z.object({ count: z.int() }),
      compute,
      false,
      true,
      strongDb,
    );
    expect(daytime).toMatchObject({
      data: { count: 10 },
      meta: {
        computedAt: olderAt.toISOString(),
        nightMode: false,
        fromCache: true,
      },
    });
    expect(compute).not.toHaveBeenCalled();

    // Nighttime: skips Postgres completely, including on forced refresh.
    repoSpy.mockClear();
    vi.setSystemTime(new Date("2026-12-04T12:10:00Z"));
    const nighttime = await readWithNightSnapshot(
      "dashboard-counts",
      z.object({ count: z.int() }),
      compute,
      true,
      true,
      strongDb,
    );
    expect(nighttime).toMatchObject({
      data: null,
      meta: { computedAt: null, nightMode: true, fromCache: true },
    });
    expect(repoSpy).not.toHaveBeenCalled();
    expect(compute).not.toHaveBeenCalled();
  },
);

it("preserves DO dirty invalidations when Postgres and DO share the same computedAt", async () => {
  vi.useFakeTimers();
  const sameAt = new Date("2026-12-04T18:00:00Z");
  vi.setSystemTime(sameAt);
  const owner = new DatabaseFreshnessFake();
  setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
  const store = createFakeSnapshotStore({
    version: 1,
    payload: { count: 5 },
    computedAt: sameAt,
    dirty: false,
  });
  vi.spyOn(repositoryAccess, "repositoryQueries").mockReturnValue(store.client);
  await owner.writeObservabilitySnapshot(
    "sources",
    1,
    '{"count":5}',
    sameAt.toISOString(),
  );
  await owner.markObservabilitySnapshotDirty(["sources"]);

  const waitUntil = vi.fn<(task: Promise<unknown>) => void>();
  const compute = vi.fn(async () => ({ count: 6 }));
  const result = await runWithExecutionCtx({ waitUntil }, () =>
    readWithNightSnapshot(
      "sources",
      z.object({ count: z.int() }),
      compute,
      false,
      true,
      strongDb,
    ),
  );

  expect(result).toMatchObject({
    data: { count: 5 },
    meta: { stale: true, fromCache: true },
  });
  expect(waitUntil).toHaveBeenCalledTimes(1);
  await waitUntil.mock.calls[0]?.[0];
  expect(compute).toHaveBeenCalledTimes(1);
});

it("computes live by day, throttles frequent DO writes, and serves the retained copy at night", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-04T18:00:00Z"));
  const owner = new DatabaseFreshnessFake();
  setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
  const schema = z.object({ count: z.int() });
  let n = 0;
  const compute = vi.fn(async () => ({ count: ++n }));
  const writeSpy = vi.spyOn(owner, "writeObservabilitySnapshot");
  const read = () =>
    readLiveWithNightSnapshot("work-status:test", schema, compute);

  // First daytime call computes live and writes the retained copy.
  const first = await read();
  expect(first).toMatchObject({
    data: { count: 1 },
    meta: { fromCache: false, nightMode: false },
  });
  expect(writeSpy).toHaveBeenCalledTimes(1);

  // A poll 15s later still computes live (never serves cached by day), but skips the redundant DO write.
  vi.advanceTimersByTime(15_000);
  const second = await read();
  expect(second).toMatchObject({
    data: { count: 2 },
    meta: { fromCache: false, nightMode: false },
  });
  expect(compute).toHaveBeenCalledTimes(2);
  expect(writeSpy).toHaveBeenCalledTimes(1);

  // After the throttle window (60s), the next daytime poll refreshes the retained DO copy.
  vi.advanceTimersByTime(50_000);
  const third = await read();
  expect(third).toMatchObject({
    data: { count: 3 },
    meta: { fromCache: false, nightMode: false },
  });
  expect(writeSpy).toHaveBeenCalledTimes(2);

  // At night, serves the retained DO copy without calling compute and preserves its computedAt.
  vi.setSystemTime(new Date("2026-12-05T07:30:00Z"));
  const night = await read();
  expect(night).toMatchObject({
    data: { count: 3 },
    meta: {
      nightMode: true,
      fromCache: true,
      computedAt: third.meta.computedAt,
    },
  });
  expect(compute).toHaveBeenCalledTimes(3);

  // Post-commit writeNightSnapshot updates the retained copy at night so the next read sees it.
  await writeNightSnapshot(
    "work-status:test",
    schema,
    { count: 4 },
    new Date("2026-12-05T07:31:00Z"),
  );
  const afterPromote = await read();
  expect(afterPromote).toMatchObject({
    data: { count: 4 },
    meta: { computedAt: "2026-12-05T07:31:00.000Z", fromCache: true },
  });
});

it("keeps queued refreshes available when an earlier one never finishes", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-04T18:00:00Z"));
  const owner = new DatabaseFreshnessFake();
  setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
  for (const key of ["queue-stuck", "queue-next"])
    await owner.writeObservabilitySnapshot(
      key,
      1,
      '{"count":1}',
      new Date().toISOString(),
    );
  vi.advanceTimersByTime(300_001);
  const visit = async () => {
    const queue: (() => Promise<void>)[] = [];
    const read = (key: string, compute: () => Promise<{ count: number }>) =>
      readWithNightSnapshot(
        key,
        z.object({ count: z.int() }),
        compute,
        false,
        true,
        undefined,
        {
          scheduleRefresh: async (run) => {
            queue.push(run);
          },
        },
      );
    await read("queue-stuck", stuck);
    await read("queue-next", next);
    return queue;
  };
  const stuck = vi.fn(() => new Promise<{ count: number }>(() => {}));
  const next = vi.fn(async () => ({ count: 2 }));

  // The first visit is cancelled while its first refresh hangs.
  const first = await visit();
  expect(first).toHaveLength(2);
  void first[0]?.();

  const second = await visit();
  const third = await visit();
  expect(second).toHaveLength(1);
  vi.advanceTimersByTime(1);
  await second[0]?.();
  expect(next).toHaveBeenCalledTimes(1);

  // The hung key becomes available again once its reservation expires.
  vi.advanceTimersByTime(60_001);
  await third[0]?.();
  expect(next).toHaveBeenCalledTimes(1);
  const later = await visit();
  expect(later).toHaveLength(1);
  void later[0]?.();
  expect(stuck).toHaveBeenCalledTimes(2);
});
