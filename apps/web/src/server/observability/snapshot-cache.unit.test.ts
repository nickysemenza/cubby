import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { runWithExecutionCtx, setCfEnv } from "~/server/cf-env";
import { boundedStaleDb, db as strongDb } from "~/server/db";
import * as repositoryAccess from "~/server/db/repository-access.boundary";
import { DatabaseFreshnessFake } from "~/server/testing/database-freshness";

import { readWithNightSnapshot } from "./snapshot-cache";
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

it("routes Postgres snapshot reads and writes to strongDb when callers pass boundedStaleDb", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-04T18:00:00Z"));
  const owner = new DatabaseFreshnessFake();
  setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
  const store = createFakeSnapshotStore(null);
  const queriesSpy = vi
    .spyOn(repositoryAccess, "repositoryQueries")
    .mockReturnValue(store.client);
  const waitUntil = vi.fn<(task: Promise<unknown>) => void>();

  const result = await runWithExecutionCtx({ waitUntil }, () =>
    readWithNightSnapshot(
      "dashboard-counts",
      z.object({ count: z.int() }),
      async () => ({ count: 42 }),
      false,
      false,
      boundedStaleDb,
    ),
  );

  expect(result).toMatchObject({
    data: { count: 42 },
    meta: { fromCache: false },
  });
  expect(waitUntil).toHaveBeenCalledTimes(1);
  await waitUntil.mock.calls[0]?.[0];

  expect(store.writes).toHaveLength(1);
  expect(store.writes[0]?.payload).toEqual({ count: 42 });
  // Both the initial read and the background write must have used strongDb,
  // never the read-only bounded-stale pool.
  expect(queriesSpy).toHaveBeenCalledTimes(2);
  for (const [handle] of queriesSpy.mock.calls) {
    expect(handle).toBe(strongDb);
    expect(handle).not.toBe(boundedStaleDb);
  }
});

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
  "serves the valid older snapshot at night when the newer copy is unusable",
  async ({ version, payload }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T12:10:00Z"));
    const owner = new DatabaseFreshnessFake();
    setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
    const olderAt = new Date("2026-12-04T10:06:00Z");
    const store = createFakeSnapshotStore({
      version: 1,
      payload: { count: 10 },
      computedAt: olderAt,
      dirty: false,
    });
    vi.spyOn(repositoryAccess, "repositoryQueries").mockReturnValue(
      store.client,
    );
    await owner.writeObservabilitySnapshot(
      "dashboard-counts",
      version,
      payload,
      "2026-12-04T10:08:00Z",
    );
    const compute = vi.fn(async () => ({ count: 99 }));
    const result = await readWithNightSnapshot(
      "dashboard-counts",
      z.object({ count: z.int() }),
      compute,
      false,
      false,
      strongDb,
    );
    expect(result).toMatchObject({
      data: { count: 10 },
      meta: { computedAt: olderAt.toISOString(), nightMode: true, stale: true },
    });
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
