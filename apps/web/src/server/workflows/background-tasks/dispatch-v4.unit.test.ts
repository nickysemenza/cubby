import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { householdDateTime } from "~/lib/household-date";
import { withCfEnv } from "~/server/cf-env";
import {
  WorkDeferredError,
  WorkRetainedOriginalPendingError,
} from "~/server/errors/work-errors";
import { createTestSqlStorage } from "~/server/machinery/cron-gate/cron-gate.fixtures";
import { CronGateDurableObjectImpl } from "~/server/machinery/cron-gate/durable-object-impl";
import type { CronGateRpc } from "~/server/machinery/cron-gate/rpc";
import { mockWhereDatabase } from "~/server/testing/mock-db";
import { backgroundJobMessageSchema } from "~/server/worker/background-jobs";
import type {
  DirectPageResult,
  PageJson,
} from "~/server/workflows/background-tasks/direct-page";

import {
  executeBackgroundJobV4,
  runDerivedCatchUpPostWork,
  SWEEP_MULTI_PAGE_BUDGET_MS,
} from "./dispatch-v4";

const {
  pollDueTrackingLinks,
  flagExpensiveQueries,
  rebuildSnapshotPage,
  sweepDerivedTargetPage,
  latestSweepMarker,
  drainDerivedWrites,
  recoverStrandedSweeps,
  compactEntityKindCounts,
  runDirectProductCoverLookup,
  detectInventoryItems,
  refreshDirtyCoachingMembers,
  backfillPendingHealthDays,
  reconcilePendingHealthTombstones,
  archivePendingHealthReadings,
  drainPendingHealthArchiveDeletions,
  launchMaintenanceRun,
  reconcileOverdueSourceReminders,
  discoverNutritionRepairs,
  recordDailyGoalProgress,
  dispatchBackgroundAlerts,
  syncDeliveryLiveActivities,
} = vi.hoisted(() => ({
  pollDueTrackingLinks: vi.fn(async () => {}),
  flagExpensiveQueries: vi.fn(async () => {}),
  rebuildSnapshotPage: vi.fn(async (): Promise<DirectPageResult> => ({
    cursor: { pages: 1 },
    done: false,
  })),
  sweepDerivedTargetPage: vi.fn(
    async (
      _db: unknown,
      _computes: unknown,
      _target: string,
      _raw: PageJson | null,
    ): Promise<DirectPageResult> => ({ cursor: null, done: true }),
  ),
  latestSweepMarker: vi.fn(async () => 0),
  drainDerivedWrites: vi.fn(async () => ({
    skipped: false,
    drained: 0,
    refreshed: 0,
    broad: [] as string[],
    fenced: [] as string[],
    more: false,
    lagMs: null as number | null,
  })),
  recoverStrandedSweeps: vi.fn(async () => [] as string[]),
  compactEntityKindCounts: vi.fn(async () => {}),
  runDirectProductCoverLookup: vi.fn(
    async (): Promise<{
      claimed: number;
      failures: Error[];
      nextAt: Date | null;
    }> => ({ claimed: 0, failures: [], nextAt: null }),
  ),
  detectInventoryItems: vi.fn(async () => {}),
  refreshDirtyCoachingMembers: vi.fn(async () => {}),
  backfillPendingHealthDays: vi.fn(async () => ({
    processedStreams: 0,
    more: false,
  })),
  reconcilePendingHealthTombstones: vi.fn(async () => ({
    reconciledStreams: 0,
    reconciledTombstones: 0,
    failedStreams: 0,
    more: false,
  })),
  archivePendingHealthReadings: vi.fn(async () => ({
    archivedMonths: 0,
    archivedSamples: 0,
    prunedReadings: 0,
    prunedParts: 0,
    prunedTombstones: 0,
    segments: [],
    more: false,
  })),
  drainPendingHealthArchiveDeletions: vi.fn(async () => ({
    deletedCount: 0,
    failedCount: 0,
    failedKeys: [],
  })),
  launchMaintenanceRun: vi.fn(async () => ({ runId: "RUN-MAINT1" })),
  reconcileOverdueSourceReminders: vi.fn(async () => {}),
  discoverNutritionRepairs: vi.fn(async () => {}),
  recordDailyGoalProgress: vi.fn(async () => []),
  dispatchBackgroundAlerts: vi.fn(async (): Promise<Date | null> => null),
  syncDeliveryLiveActivities: vi.fn(
    async (): Promise<{ nextWakeAt: Date | null }> => ({ nextWakeAt: null }),
  ),
}));
class LocationHasNoImagesToAnalyzeError extends Error {}
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- drives WorkDeferredError handling in location_inventory without model calls.
vi.mock("~/server/ai/enrichment/location-vision", () => ({
  detectInventoryItems,
  LocationHasNoImagesToAnalyzeError,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- dispatch-v4 imports each job directly; the spies prove bounds and multi-page looping.
vi.mock("~/domains/shipment/server/service/tracking-links", () => ({
  pollDueTrackingLinks,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- dispatch-v4 invokes the pg_stat_statements check inside tracking-link-poll.
vi.mock("~/server/observability/expensive-queries", () => ({
  flagExpensiveQueries,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- dispatch-v4 imports the rebuild directly; the stub drives multi-page continuation.
vi.mock("~/server/generic/derived/service/rebuild", () => ({
  rebuildSnapshotPage,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- dispatch-v4 imports the target sweep directly; the spy drives multi-page scenarios.
vi.mock("~/server/generic/derived/service/refresh", () => ({
  sweepDerivedTargetPage,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- avoids DB query after target sweep completion in unit tests.
vi.mock("~/server/generic/derived/repo/write-capture", () => ({
  latestSweepMarker,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- drives multi-page derived_drain scenarios without DB.
vi.mock("~/server/generic/derived/service/drain", () => ({
  drainDerivedWrites,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- avoids DB query after drain completion in unit tests.
vi.mock("~/server/generic/derived/service/recompute-status", () => ({
  recoverStrandedSweeps,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- avoids DB query after drain completion in unit tests.
vi.mock("~/domains/dashboard/server/repo/dashboard", () => ({
  compactEntityKindCounts,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- drive queue timing and page results without a provider or database.
vi.mock("~/domains/product/server/service/cover-lookup", () => ({
  runDirectProductCoverLookup,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- derived drain tests use a fake database.
vi.mock("~/domains/product/server/repo/catalog-requests", () => ({
  wakeReadyCatalogQualityWaits: async () => {},
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- avoids loading full domain compute graph in unit tests.
vi.mock("~/server/workflows/derived-computes", () => ({
  derivedComputes: {},
  renewConversionPage: vi.fn(async () => ({ cursor: null, done: true })),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- isolates derived_catch_up health post-work orchestration in unit tests.
vi.mock("~/domains/coaching/server/service/coaching.service", () => ({
  refreshDirtyCoachingMembers,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- avoids requiring USDA Durable Object binding in derived_catch_up unit tests.
vi.mock("~/domains/usda-release/server/service/client", () => ({
  requestUsdaRelease: vi.fn(() => fromPartial({})),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- isolates derived_catch_up health post-work orchestration in unit tests.
vi.mock("~/domains/health/server/repo/archive", () => ({
  backfillPendingHealthDays,
  reconcilePendingHealthTombstones,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- isolates derived_catch_up health post-work orchestration in unit tests.
vi.mock("~/domains/health/server/repo/health-archive-r2", () => ({
  archivePendingHealthReadings,
  drainPendingHealthArchiveDeletions,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- isolates daily-maintenance enqueueing without running full maintenance DB writes.
vi.mock("~/domains/maintenance/server/service/maintenance.service", () => ({
  launchMaintenanceRun,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- isolates daily-maintenance enqueueing from reminder SQL.
vi.mock("~/domains/observability/server/repo/source-freshness", () => ({
  reconcileOverdueSourceReminders,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- isolates daily-maintenance enqueueing from nutrition discovery SQL.
vi.mock("~/domains/work/server/repo/nutrition-repair-discovery", () => ({
  discoverNutritionRepairs,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- verifies daily_goal_progress handler and confirms daily-maintenance never invokes it inline.
vi.mock("~/domains/observability/server/repo/goal-progress-day", () => ({
  recordDailyGoalProgress,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- isolates push_deliver wakeup scheduling without APNs or Postgres.
vi.mock("~/server/generic/push/repo/delivery", () => ({
  dispatchBackgroundAlerts,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- isolates push_deliver live-activity wakeup scheduling without Postgres.
vi.mock("~/domains/observability/server/repo/delivery-live-activity", () => ({
  syncDeliveryLiveActivities,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  rebuildSnapshotPage.mockImplementation(async () => ({
    cursor: { pages: 1 },
    done: false,
  }));
  sweepDerivedTargetPage.mockImplementation(async () => ({
    cursor: null,
    done: true,
  }));
  latestSweepMarker.mockResolvedValue(0);
  runDirectProductCoverLookup.mockResolvedValue({
    claimed: 0,
    failures: [],
    nextAt: null,
  });
  drainDerivedWrites.mockResolvedValue({
    skipped: false,
    drained: 0,
    refreshed: 0,
    broad: [],
    fenced: [],
    more: false,
    lagMs: null,
  });
  refreshDirtyCoachingMembers.mockResolvedValue(undefined);
  backfillPendingHealthDays.mockResolvedValue({
    processedStreams: 0,
    more: false,
  });
  reconcilePendingHealthTombstones.mockResolvedValue({
    reconciledStreams: 0,
    reconciledTombstones: 0,
    failedStreams: 0,
    more: false,
  });
  archivePendingHealthReadings.mockResolvedValue({
    archivedMonths: 0,
    archivedSamples: 0,
    prunedReadings: 0,
    prunedParts: 0,
    prunedTombstones: 0,
    segments: [],
    more: false,
  });
  drainPendingHealthArchiveDeletions.mockResolvedValue({
    deletedCount: 0,
    failedCount: 0,
    failedKeys: [],
  });
  dispatchBackgroundAlerts.mockResolvedValue(null);
  syncDeliveryLiveActivities.mockResolvedValue({ nextWakeAt: null });
});

function makeCronGateEnv(options?: {
  activeSlots?: number;
  loseClearReply?: boolean;
  send?: ReturnType<typeof vi.fn>;
}) {
  const send =
    options?.send ??
    vi.fn(async (_body: unknown, _options?: { delaySeconds: number }) => {});
  let setting: string | null = null;
  const setSetting: CronGateRpc["setSetting"] = async (
    _key,
    value,
    options,
  ) => {
    const applied = options?.ifCurrent === setting;
    if (applied) setting = value;
    if (applied && value === null && options?.ifCurrent && loseClearReply)
      return { applied: false, value: null };
    return { applied, value: setting };
  };
  const loseClearReply = options?.loseClearReply;
  const activeSlotCount = vi.fn(async () => options?.activeSlots ?? 0);
  const acquireSlot = vi.fn(async () => ({
    acquired: true as const,
    activeCount: 1,
    expiresAtMs: Date.now() + 60_000,
  }));
  const releaseSlot = vi.fn(async () => true);
  const recordJobOutcome = vi.fn(async () => {});
  const env = fromPartial<Env>({
    CRON_GATE: {
      idFromName: () => fromPartial({}),
      get: () =>
        fromPartial({
          activeSlotCount,
          acquireSlot,
          releaseSlot,
          recordJobOutcome,
          getSetting: async () => setting,
          setSetting,
        }),
    },
    BACKGROUND_QUEUE: fromPartial({ send }),
  });
  return {
    env,
    send,
    activeSlotCount,
    acquireSlot,
    releaseSlot,
    recordJobOutcome,
  };
}

it("coalesces concurrent catalog pages, replaces a later deadline, and advances an empty owner", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-15T20:00:00Z"));
  const { env, send } = makeCronGateEnv();
  const db = mockWhereDatabase();
  const job = { version: 4, kind: "product_cover_lookup" } as const;
  const nextAt = new Date(Date.now() + 15 * 60_000);
  runDirectProductCoverLookup.mockResolvedValue({
    claimed: 10,
    failures: [],
    nextAt,
  });

  await withCfEnv(env, () =>
    Promise.all(
      Array.from({ length: 6 }, () => executeBackgroundJobV4(db, job)),
    ),
  );
  expect(send).toHaveBeenCalledExactlyOnceWith(
    { ...job, wakeToken: expect.any(String) },
    { delaySeconds: 900 },
  );
  const superseded = backgroundJobMessageSchema.parse(send.mock.calls[0]?.[0]);
  send.mockClear();
  runDirectProductCoverLookup.mockResolvedValueOnce({
    claimed: 1,
    failures: [],
    nextAt: new Date(Date.now() + 300_000),
  });
  await withCfEnv(env, () => executeBackgroundJobV4(db, job));
  const owner = backgroundJobMessageSchema.parse(send.mock.calls[0]?.[0]);
  expect(send).toHaveBeenCalledExactlyOnceWith(owner, { delaySeconds: 300 });
  send.mockClear();
  runDirectProductCoverLookup.mockClear();
  await withCfEnv(env, () => executeBackgroundJobV4(db, superseded));
  expect(runDirectProductCoverLookup).not.toHaveBeenCalled();
  vi.setSystemTime(new Date(Date.now() + 300_000));
  runDirectProductCoverLookup.mockResolvedValueOnce({
    claimed: 0,
    failures: [],
    nextAt,
  });
  await withCfEnv(env, () => executeBackgroundJobV4(db, owner));
  expect(send).toHaveBeenCalledExactlyOnceWith(
    { ...job, wakeToken: expect.any(String) },
    { delaySeconds: 600 },
  );
  const last = backgroundJobMessageSchema.parse(send.mock.calls[0]?.[0]);
  send.mockClear();
  runDirectProductCoverLookup.mockResolvedValueOnce({
    claimed: 0,
    failures: [],
    nextAt: null,
  });
  await withCfEnv(env, () => executeBackgroundJobV4(db, last));
  expect(send).not.toHaveBeenCalled();
});

it("releases a failed send so an empty redelivery can reserve the retry", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-15T20:00:00Z"));
  const { env, send } = makeCronGateEnv();
  const db = mockWhereDatabase();
  const job = { version: 4, kind: "product_cover_lookup" } as const;
  const nextAt = new Date(Date.now() + 900_000);
  runDirectProductCoverLookup
    .mockResolvedValueOnce({ claimed: 10, failures: [], nextAt })
    .mockResolvedValueOnce({ claimed: 0, failures: [], nextAt });
  send.mockRejectedValueOnce(new Error("Synthetic queue send error"));
  await expect(
    withCfEnv(env, () => executeBackgroundJobV4(db, job)),
  ).rejects.toThrow("Synthetic queue send error");
  send.mockClear();
  await withCfEnv(env, () => executeBackgroundJobV4(db, job));
  expect(send).toHaveBeenCalledExactlyOnceWith(
    { ...job, wakeToken: expect.any(String) },
    { delaySeconds: 900 },
  );
});

it("keeps the retry another worker schedules while an empty timer is active", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-15T20:00:00Z"));
  const { env, send } = makeCronGateEnv();
  const db = mockWhereDatabase();
  const job = { version: 4, kind: "product_cover_lookup" } as const;
  const nextAt = new Date(Date.now() + 300_000);
  runDirectProductCoverLookup.mockResolvedValueOnce({
    claimed: 1,
    failures: [],
    nextAt,
  });
  await withCfEnv(env, () => executeBackgroundJobV4(db, job));
  const timer = backgroundJobMessageSchema.parse(send.mock.calls[0]?.[0]);
  send.mockClear();
  vi.setSystemTime(nextAt);
  const started = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<{
    claimed: number;
    failures: Error[];
    nextAt: Date | null;
  }>();
  runDirectProductCoverLookup.mockImplementationOnce(() => {
    started.resolve();
    return finished.promise;
  });
  const delivery = withCfEnv(env, () => executeBackgroundJobV4(db, timer));
  await started.promise;
  runDirectProductCoverLookup.mockResolvedValueOnce({
    claimed: 1,
    failures: [],
    nextAt: new Date(Date.now() + 900_000),
  });
  await withCfEnv(env, () => executeBackgroundJobV4(db, job));
  finished.resolve({ claimed: 0, failures: [], nextAt: null });
  await delivery;
  expect(send).toHaveBeenCalledExactlyOnceWith(
    { ...job, wakeToken: expect.any(String) },
    { delaySeconds: 900 },
  );
  const successor = backgroundJobMessageSchema.parse(send.mock.calls[0]?.[0]);
  runDirectProductCoverLookup.mockClear();
  await withCfEnv(env, () => executeBackgroundJobV4(db, successor));
  expect(runDirectProductCoverLookup).toHaveBeenCalledExactlyOnceWith(db, {
    skipOverdueWhenIdle: false,
  });
});

it("recovers a consumed timer when its successor send fails", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-15T20:00:00Z"));
  const { env, send } = makeCronGateEnv();
  const db = mockWhereDatabase();
  const job = { version: 4, kind: "product_cover_lookup" } as const;
  const nextAt = new Date(Date.now() + 300_000);
  runDirectProductCoverLookup.mockResolvedValueOnce({
    claimed: 1,
    failures: [],
    nextAt,
  });
  await withCfEnv(env, () => executeBackgroundJobV4(db, job));
  const timer = backgroundJobMessageSchema.parse(send.mock.calls[0]?.[0]);
  vi.setSystemTime(nextAt);
  runDirectProductCoverLookup.mockResolvedValue({
    claimed: 0,
    failures: [],
    nextAt: new Date(Date.now() + 900_000),
  });
  send.mockRejectedValueOnce(new Error("Synthetic queue send error"));
  await expect(
    withCfEnv(env, () => executeBackgroundJobV4(db, timer, "catalog-retry", 1)),
  ).rejects.toThrow("Synthetic queue send error");
  send.mockClear();
  await withCfEnv(env, () =>
    executeBackgroundJobV4(db, timer, "catalog-retry", 2),
  );
  expect(send).toHaveBeenCalledExactlyOnceWith(
    { ...job, wakeToken: expect.any(String) },
    { delaySeconds: 900 },
  );
});

it("runs a first delivery when the timer clear committed before the RPC retry", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-15T20:00:00Z"));
  const { env, send } = makeCronGateEnv({ loseClearReply: true });
  const db = mockWhereDatabase();
  const job = { version: 4, kind: "product_cover_lookup" } as const;
  runDirectProductCoverLookup.mockResolvedValueOnce({
    claimed: 1,
    failures: [],
    nextAt: new Date(Date.now() + 300_000),
  });
  await withCfEnv(env, () => executeBackgroundJobV4(db, job));
  const timer = backgroundJobMessageSchema.parse(send.mock.calls[0]?.[0]);
  runDirectProductCoverLookup.mockClear();
  await withCfEnv(env, () =>
    executeBackgroundJobV4(db, timer, "catalog-retry", 1),
  );
  expect(runDirectProductCoverLookup).toHaveBeenCalledExactlyOnceWith(db, {
    skipOverdueWhenIdle: false,
  });
});

it("rechecks an overdue locked row once, then looks only for future work when idle", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-15T20:00:00Z"));
  const { env, send } = makeCronGateEnv();
  const db = mockWhereDatabase();
  const job = { version: 4, kind: "product_cover_lookup" } as const;
  runDirectProductCoverLookup.mockResolvedValueOnce({
    claimed: 0,
    failures: [],
    nextAt: new Date(Date.now() - 1000),
  });
  await withCfEnv(env, () => executeBackgroundJobV4(db, job));
  expect(send).toHaveBeenCalledExactlyOnceWith(
    { ...job, wakeToken: expect.any(String), overdueRecheck: true },
    { delaySeconds: 60 },
  );
  const timer = backgroundJobMessageSchema.parse(send.mock.calls[0]?.[0]);
  send.mockClear();
  runDirectProductCoverLookup.mockClear();
  await withCfEnv(env, () => executeBackgroundJobV4(db, timer));
  expect(runDirectProductCoverLookup).toHaveBeenCalledExactlyOnceWith(db, {
    skipOverdueWhenIdle: true,
  });
  expect(send).not.toHaveBeenCalled();
});

it("immediately continues when an unrelated retry became due during the overdue recheck", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-15T20:00:00Z"));
  const { env, send } = makeCronGateEnv();
  const db = mockWhereDatabase();
  const job = { version: 4, kind: "product_cover_lookup" } as const;
  runDirectProductCoverLookup.mockResolvedValueOnce({
    claimed: 0,
    failures: [],
    nextAt: new Date(Date.now() - 1),
  });
  await withCfEnv(env, () => executeBackgroundJobV4(db, job));
  const timer = backgroundJobMessageSchema.parse(send.mock.calls[0]?.[0]);
  send.mockClear();
  runDirectProductCoverLookup.mockImplementationOnce(async () => {
    const due = Date.now() + 50;
    vi.setSystemTime(new Date(due + 50));
    return { claimed: 0, failures: [], nextAt: new Date(due) };
  });
  await withCfEnv(env, () => executeBackgroundJobV4(db, timer));
  expect(send).toHaveBeenCalledExactlyOnceWith(
    { ...job, wakeToken: expect.any(String) },
    undefined,
  );
});

it("recovers a pending retry at the morning sweep", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-15T14:00:00Z"));
  const { env, send } = makeCronGateEnv();
  const db = mockWhereDatabase();
  runDirectProductCoverLookup.mockResolvedValueOnce({
    claimed: 0,
    failures: [],
    nextAt: new Date(Date.now() + 60_000),
  });

  await withCfEnv(env, () =>
    executeBackgroundJobV4(db, {
      version: 4,
      kind: "scheduled_job",
      jobKey: "product-cover-lookup",
    }),
  );
  expect(runDirectProductCoverLookup).toHaveBeenCalledExactlyOnceWith(db, {
    skipOverdueWhenIdle: false,
  });
  expect(send).toHaveBeenCalledExactlyOnceWith(
    { version: 4, kind: "product_cover_lookup", wakeToken: expect.any(String) },
    { delaySeconds: 60 },
  );
});

it.each([
  { hours: 9, expectedDelay: null },
  { hours: 16, expectedDelay: 43_200 },
])("bounds a retry due in $hours hours", async ({ hours, expectedDelay }) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-15T22:00:00Z"));
  const { env, send } = makeCronGateEnv();
  const job = { version: 4, kind: "product_cover_lookup" } as const;
  runDirectProductCoverLookup.mockResolvedValueOnce({
    claimed: 1,
    failures: [],
    nextAt: new Date(Date.now() + hours * 3_600_000),
  });

  await withCfEnv(env, () => executeBackgroundJobV4(mockWhereDatabase(), job));
  const ownedJob = { ...job, wakeToken: expect.any(String) };
  expect(send.mock.calls).toEqual(
    expectedDelay === null ? [] : [[ownedJob, { delaySeconds: expectedDelay }]],
  );
});

it("dispatches tracking-link polling with its own cron outcome and keeps the poll bounded", async () => {
  const message = backgroundJobMessageSchema.parse({
    version: 4,
    kind: "scheduled_job",
    jobKey: "tracking-link-poll",
  });
  const db = mockWhereDatabase();
  const recordJobOutcome = vi.fn(async () => {});
  const env = fromPartial<Env>({
    CRON_GATE: {
      idFromName: () => fromPartial({}),
      get: () => fromPartial({ recordJobOutcome }),
    },
  });

  await withCfEnv(env, () => executeBackgroundJobV4(db, message));

  expect(pollDueTrackingLinks).toHaveBeenCalledExactlyOnceWith(db, {
    limit: 6,
    budgetMs: 90_000,
  });
  expect(flagExpensiveQueries).toHaveBeenCalledExactlyOnceWith(db);
  expect(recordJobOutcome).toHaveBeenCalledExactlyOnceWith(
    "tracking-link-poll",
    expect.objectContaining({ status: "ok" }),
    undefined,
  );
});

it("does not fail tracking-link-poll when the expensive query check rejects", async () => {
  flagExpensiveQueries.mockRejectedValueOnce(
    new Error("Synthetic pg_stat_statements failure"),
  );
  const message = backgroundJobMessageSchema.parse({
    version: 4,
    kind: "scheduled_job",
    jobKey: "tracking-link-poll",
  });
  const db = mockWhereDatabase();
  const recordJobOutcome = vi.fn(async () => {});
  const env = fromPartial<Env>({
    CRON_GATE: {
      idFromName: () => fromPartial({}),
      get: () => fromPartial({ recordJobOutcome }),
    },
  });

  await withCfEnv(env, () => executeBackgroundJobV4(db, message));

  expect(pollDueTrackingLinks).toHaveBeenCalledOnce();
  expect(flagExpensiveQueries).toHaveBeenCalledOnce();
  expect(recordJobOutcome).toHaveBeenCalledExactlyOnceWith(
    "tracking-link-poll",
    expect.objectContaining({ status: "ok" }),
    undefined,
  );
});

it.each(["manual", "write"])(
  "preserves quiet-hours policy on %s rebuild continuations",
  async (reason) => {
    const send = vi.fn(async () => {});
    const env = fromPartial<Env>({ BACKGROUND_QUEUE: { send } });
    await withCfEnv(env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "derived_snapshot",
        reason,
      }),
    );
    expect(send).toHaveBeenCalledWith(
      {
        version: 4,
        kind: "derived_snapshot",
        cursor: { pages: 1 },
        leaseToken: expect.any(String),
        ...(reason === "manual" ? { reason } : {}),
      },
      undefined,
    );
  },
);

it("defers a fresh quality sweep when the active sweep may have passed a changed rule", async () => {
  const { env, send, activeSlotCount } = makeCronGateEnv({ activeSlots: 1 });
  await withCfEnv(env, () =>
    executeBackgroundJobV4(mockWhereDatabase(), {
      kind: "derived_quality",
      version: 4,
    }),
  );
  expect(activeSlotCount).toHaveBeenCalledWith("derived_quality");
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "derived_quality", version: 4 }),
    expect.objectContaining({ delaySeconds: 60 }),
  );
});

describe("multi-page singleton sweep loop", () => {
  it("runs multiple pages under one CronGateDO acquire/release pair until done", async () => {
    const seenCursors: (PageJson | null)[] = [];
    const pages: DirectPageResult[] = [
      { cursor: { afterId: "id-1", processed: 50 }, done: false },
      { cursor: { afterId: "id-2", processed: 100 }, done: false },
      { cursor: null, done: true },
    ];
    sweepDerivedTargetPage.mockImplementation(
      async (_db, _computes, _target, raw) => {
        seenCursors.push(raw);
        return pages[seenCursors.length - 1]!;
      },
    );
    const { env, send, acquireSlot, releaseSlot } = makeCronGateEnv();

    await withCfEnv(env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "derived_target_sweep",
        target: "email.dataQuality",
      }),
    );

    expect(seenCursors).toEqual([
      null,
      { afterId: "id-1", processed: 50 },
      { afterId: "id-2", processed: 100 },
    ]);
    expect(acquireSlot).toHaveBeenCalledTimes(1);
    expect(releaseSlot).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("stops immediately when the wall-time budget is reached and hands off to a continuation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T20:00:00Z")); // 13:00 PDT (daytime)
    const seenCursors: (PageJson | null)[] = [];
    sweepDerivedTargetPage.mockImplementation(
      async (_db, _computes, _target, raw) => {
        seenCursors.push(raw);
        const pageNumber = seenCursors.length;
        // Page 1 takes 4s (< budget), page 2 pushes elapsed past budget.
        vi.advanceTimersByTime(
          pageNumber === 1 ? 4_000 : SWEEP_MULTI_PAGE_BUDGET_MS,
        );
        return {
          cursor: { afterId: `id-${pageNumber}`, processed: pageNumber * 50 },
          done: false,
        };
      },
    );
    const { env, send, acquireSlot, releaseSlot } = makeCronGateEnv();

    await withCfEnv(env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "derived_target_sweep",
        target: "email.dataQuality",
      }),
    );

    expect(seenCursors).toEqual([null, { afterId: "id-1", processed: 50 }]);
    expect(acquireSlot).toHaveBeenCalledTimes(1);
    expect(releaseSlot).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith(
      {
        version: 4,
        kind: "derived_target_sweep",
        target: "email.dataQuality",
        cursor: { afterId: "id-2", processed: 100 },
        leaseToken: expect.any(String),
      },
      undefined,
    );
  });

  it("stops immediately on waiting (availableAt), extends lease, and enqueues delayed continuation", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-06-15T20:00:00Z");
    vi.setSystemTime(now);
    const seenCursors: (PageJson | null)[] = [];
    sweepDerivedTargetPage.mockImplementation(
      async (_db, _computes, _target, raw): Promise<DirectPageResult> => {
        seenCursors.push(raw);
        if (seenCursors.length === 1) {
          return { cursor: { afterId: "id-1", processed: 50 }, done: false };
        }
        return {
          cursor: { afterId: "id-1", processed: 50, fenceRetries: 1 },
          availableAt: new Date(now.getTime() + 15_000),
          done: false,
        };
      },
    );
    const { env, send, acquireSlot, releaseSlot } = makeCronGateEnv();

    await withCfEnv(env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "derived_target_sweep",
        target: "email.dataQuality",
      }),
    );

    expect(seenCursors).toHaveLength(2);
    expect(acquireSlot).toHaveBeenCalledTimes(2);
    expect(releaseSlot).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith(
      {
        version: 4,
        kind: "derived_target_sweep",
        target: "email.dataQuality",
        cursor: { afterId: "id-1", processed: 50, fenceRetries: 1 },
        leaseToken: expect.any(String),
      },
      { delaySeconds: 15 },
    );
  });

  it("stops immediately on error and releases the CronGateDO slot cleanly in finally", async () => {
    let call = 0;
    sweepDerivedTargetPage.mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        return { cursor: { afterId: "id-1", processed: 50 }, done: false };
      }
      throw new Error("synthetic page failure");
    });
    const { env, send, acquireSlot, releaseSlot } = makeCronGateEnv();

    await expect(
      withCfEnv(env, () =>
        executeBackgroundJobV4(mockWhereDatabase(), {
          version: 4,
          kind: "derived_target_sweep",
          target: "email.dataQuality",
        }),
      ),
    ).rejects.toThrow("synthetic page failure");

    expect(call).toBe(2);
    expect(acquireSlot).toHaveBeenCalledTimes(1);
    expect(releaseSlot).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("stops routine sweeps after one page during quiet hours while letting target sweeps continue", async () => {
    vi.useFakeTimers();
    // 07:30 UTC = 00:30 PDT (inside 23:00-07:00 household quiet hours).
    vi.setSystemTime(new Date("2026-06-15T07:30:00Z"));

    let snapshotPages = 0;
    rebuildSnapshotPage.mockImplementation(async () => {
      snapshotPages += 1;
      return { cursor: { pages: snapshotPages }, done: false };
    });
    const routineEnv = makeCronGateEnv();
    await withCfEnv(routineEnv.env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "derived_snapshot",
        reason: "write",
      }),
    );
    expect(snapshotPages).toBe(1);
    expect(routineEnv.send).toHaveBeenCalledTimes(1);

    let targetPages = 0;
    sweepDerivedTargetPage.mockImplementation(async () => {
      targetPages += 1;
      return targetPages < 3
        ? { cursor: { afterId: `id-${targetPages}` }, done: false }
        : { cursor: null, done: true };
    });
    const targetEnv = makeCronGateEnv();
    await withCfEnv(targetEnv.env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "derived_target_sweep",
        target: "email.dataQuality",
      }),
    );
    expect(targetPages).toBe(3);
    expect(targetEnv.acquireSlot).toHaveBeenCalledTimes(1);
    expect(targetEnv.releaseSlot).toHaveBeenCalledTimes(1);
    expect(targetEnv.send).not.toHaveBeenCalled();
  });

  it("loops derived_drain batches in-process until caught up and stops on fenced backoff", async () => {
    drainDerivedWrites
      .mockResolvedValueOnce({
        skipped: false,
        drained: 50,
        refreshed: 50,
        broad: [],
        fenced: [],
        more: true,
        lagMs: 120,
      })
      .mockResolvedValueOnce({
        skipped: false,
        drained: 25,
        refreshed: 25,
        broad: [],
        fenced: [],
        more: false,
        lagMs: 40,
      });
    const { env, send } = makeCronGateEnv();

    await withCfEnv(env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "derived_drain",
      }),
    );

    expect(drainDerivedWrites).toHaveBeenCalledTimes(2);
    expect(compactEntityKindCounts).toHaveBeenCalledTimes(1);
    expect(recoverStrandedSweeps).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();

    vi.clearAllMocks();
    drainDerivedWrites.mockResolvedValueOnce({
      skipped: false,
      drained: 10,
      refreshed: 0,
      broad: [],
      fenced: ["email.dataQuality"],
      more: true,
      lagMs: 50,
    });
    const fencedEnv = makeCronGateEnv();
    await withCfEnv(fencedEnv.env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "derived_drain",
      }),
    );
    expect(drainDerivedWrites).toHaveBeenCalledTimes(1);
    expect(fencedEnv.send).toHaveBeenCalledExactlyOnceWith(
      { version: 4, kind: "derived_drain" },
      { delaySeconds: 2 },
    );
  });

  it("requeues WorkDeferredError (wrapped causes, epoch-0 floor, ADR 0030 quiet hours) and rethrows when enqueue fails", async () => {
    const noonPt = householdDateTime("2026-12-08", 12 * 60);
    vi.useFakeTimers({ toFake: ["Date"], now: noonPt });
    const locationId = crypto.randomUUID();
    const job = {
      version: 4 as const,
      kind: "location_inventory" as const,
      locationId,
    };

    // Wrapped WorkRetainedOriginalPendingError (new Date(0)) clamps to >= 15s.
    detectInventoryItems.mockRejectedValueOnce(
      new Error("wrapped", { cause: new WorkRetainedOriginalPendingError() }),
    );
    const { env, send } = makeCronGateEnv();
    await withCfEnv(env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), job),
    );
    expect(send).toHaveBeenCalledExactlyOnceWith(job, { delaySeconds: 15 });

    // Enqueue returning false (no BACKGROUND_QUEUE binding) MUST rethrow instead of acking.
    const deferred = new WorkDeferredError(
      "capacity wait",
      new Date(noonPt.getTime() + 45_000),
      "provider_capacity",
    );
    detectInventoryItems.mockRejectedValueOnce(deferred);
    await expect(
      withCfEnv(fromPartial<Env>({}), () =>
        executeBackgroundJobV4(mockWhereDatabase(), job),
      ),
    ).rejects.toBe(deferred);

    // ADR 0030: provider deferral during quiet hours (01:00 PT) defers to 07:00 PT.
    const oneAmPt = householdDateTime("2026-12-08", 1 * 60);
    const sevenAmPt = householdDateTime("2026-12-08", 7 * 60);
    vi.setSystemTime(oneAmPt);
    detectInventoryItems.mockRejectedValueOnce(
      new WorkDeferredError(
        "rate limited",
        new Date(oneAmPt.getTime() + 30_000),
        "rate_limit",
      ),
    );
    const nightEnv = makeCronGateEnv();
    await withCfEnv(nightEnv.env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), job),
    );
    expect(nightEnv.send).toHaveBeenCalledExactlyOnceWith(job, {
      delaySeconds: Math.ceil(
        (sevenAmPt.getTime() - oneAmPt.getTime()) / 1_000,
      ),
    });
  });

  it("defers singleton sweeps cleanly on WorkDeferredError while preserving slot lease handoff", async () => {
    const noonPt = householdDateTime("2026-12-08", 12 * 60);
    vi.useFakeTimers({ toFake: ["Date"], now: noonPt });
    rebuildSnapshotPage.mockRejectedValueOnce(
      new WorkDeferredError(
        "provider busy",
        new Date(noonPt.getTime() + 120_000),
        "provider_capacity",
      ),
    );
    const { env, send, acquireSlot, releaseSlot } = makeCronGateEnv();
    await withCfEnv(env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "derived_snapshot",
        cursor: { phase: "products" },
      }),
    );
    expect(send).toHaveBeenCalledExactlyOnceWith(
      {
        version: 4,
        kind: "derived_snapshot",
        cursor: { phase: "products" },
        leaseToken: expect.any(String),
      },
      { delaySeconds: 120 },
    );
    expect(acquireSlot).toHaveBeenCalledTimes(2);
    expect(releaseSlot).not.toHaveBeenCalled();
  });

  it.each([undefined, { phase: "products" }])(
    "runs a deferred sweep's second delivery against a stateful gate (cursor %j)",
    async (cursor) => {
      const noonPt = householdDateTime("2026-12-08", 12 * 60);
      vi.useFakeTimers({ toFake: ["Date"], now: noonPt });
      const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
      const queued: { message: unknown; delaySeconds: number }[] = [];
      const env = fromPartial<Env>({
        CRON_GATE: { idFromName: () => fromPartial({}), get: () => gate },
        BACKGROUND_QUEUE: {
          send: async (
            message: unknown,
            options?: { delaySeconds?: number },
          ) => {
            queued.push({ message, delaySeconds: options?.delaySeconds ?? 0 });
          },
        },
      });
      const deliver = (message: unknown) =>
        withCfEnv(env, () =>
          executeBackgroundJobV4(
            mockWhereDatabase(),
            backgroundJobMessageSchema.parse(message),
          ),
        );
      rebuildSnapshotPage
        .mockRejectedValueOnce(
          new WorkDeferredError(
            "provider busy",
            new Date(noonPt.getTime() + 120_000),
            "provider_capacity",
          ),
        )
        .mockResolvedValueOnce({ cursor: null, done: true });

      await deliver({ version: 4, kind: "derived_snapshot", cursor });
      expect(rebuildSnapshotPage).toHaveBeenCalledOnce();
      expect(queued).toHaveLength(1);
      const [continuation] = queued.splice(0);
      expect(continuation?.delaySeconds).toBe(120);

      vi.setSystemTime(noonPt.getTime() + 120_000);
      await deliver(continuation?.message);
      expect(rebuildSnapshotPage).toHaveBeenCalledTimes(2);
      expect(queued).toEqual([]);
      expect(await gate.activeSlotCount("derived_snapshot")).toBe(0);
    },
  );

  it("isolates backfillPendingHealthDays and reconcilePendingHealthTombstones failures so archivePendingHealthReadings and trailing deletion drain still run", async () => {
    const fakeBucket = fromPartial<Env["ARCHIVE_BUCKET"]>({});
    const env = fromPartial<Env>({
      ARCHIVE_BUCKET: fakeBucket,
    });

    // 1. reconcilePendingHealthTombstones throws: archival and trailing drain must still run.
    reconcilePendingHealthTombstones.mockRejectedValueOnce(
      new Error("reconcile boom"),
    );
    await withCfEnv(env, () => runDerivedCatchUpPostWork(mockWhereDatabase()));
    expect(backfillPendingHealthDays).toHaveBeenCalledTimes(1);
    expect(reconcilePendingHealthTombstones).toHaveBeenCalledTimes(1);
    expect(archivePendingHealthReadings).toHaveBeenCalledTimes(1);
    expect(drainPendingHealthArchiveDeletions).toHaveBeenCalledTimes(2);

    vi.clearAllMocks();

    // 2. backfillPendingHealthDays throws: reconcile, archival, and trailing drain must still run.
    backfillPendingHealthDays.mockRejectedValueOnce(new Error("backfill boom"));
    await withCfEnv(env, () => runDerivedCatchUpPostWork(mockWhereDatabase()));
    expect(backfillPendingHealthDays).toHaveBeenCalledTimes(1);
    expect(reconcilePendingHealthTombstones).toHaveBeenCalledTimes(1);
    expect(archivePendingHealthReadings).toHaveBeenCalledTimes(1);
    expect(drainPendingHealthArchiveDeletions).toHaveBeenCalledTimes(2);
  });

  it("enqueues daily_goal_progress best-effort from daily-maintenance instead of running it inline", async () => {
    const noonPt = householdDateTime("2026-12-08", 12 * 60);
    vi.useFakeTimers({ toFake: ["Date"], now: noonPt });
    const sent: unknown[] = [];
    const send = vi.fn(async (body: unknown) => {
      sent.push(body);
    });
    const { env } = makeCronGateEnv({ send });

    await withCfEnv(env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "scheduled_job",
        jobKey: "daily-maintenance",
      }),
    );
    expect(recordDailyGoalProgress).not.toHaveBeenCalled();
    expect(sent).toContainEqual({
      version: 4,
      kind: "daily_goal_progress",
    });

    // If enqueuing daily_goal_progress throws, daily-maintenance must still succeed.
    const failingSend = vi.fn(async (body: unknown) => {
      if (
        typeof body === "object" &&
        body !== null &&
        "kind" in body &&
        body.kind === "daily_goal_progress"
      ) {
        throw new Error("Synthetic queue failure");
      }
    });
    const failingEnv = makeCronGateEnv({ send: failingSend }).env;
    await expect(
      withCfEnv(failingEnv, () =>
        executeBackgroundJobV4(mockWhereDatabase(), {
          version: 4,
          kind: "scheduled_job",
          jobKey: "daily-maintenance",
        }),
      ),
    ).resolves.toBeUndefined();
    expect(recordDailyGoalProgress).not.toHaveBeenCalled();
  });

  it("guards daily_goal_progress during quiet hours (23:00-07:00 PT) and runs it during daytime", async () => {
    const nightPt = householdDateTime("2026-12-08", 1 * 60);
    vi.useFakeTimers({ toFake: ["Date"], now: nightPt });
    await executeBackgroundJobV4(mockWhereDatabase(), {
      version: 4,
      kind: "daily_goal_progress",
    });
    expect(recordDailyGoalProgress).not.toHaveBeenCalled();

    const lateNightPt = householdDateTime("2026-12-08", 23 * 60 + 15);
    vi.setSystemTime(lateNightPt);
    await executeBackgroundJobV4(mockWhereDatabase(), {
      version: 4,
      kind: "daily_goal_progress",
    });
    expect(recordDailyGoalProgress).not.toHaveBeenCalled();

    const noonPt = householdDateTime("2026-12-08", 12 * 60);
    vi.setSystemTime(noonPt);
    const db = mockWhereDatabase();
    await executeBackgroundJobV4(db, {
      version: 4,
      kind: "daily_goal_progress",
    });
    expect(recordDailyGoalProgress).toHaveBeenCalledExactlyOnceWith(db);
  });

  it("schedules push_deliver from alertWakeAt when liveActivity.nextWakeAt is null and picks the earliest wakeup when both exist", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-06-15T20:00:00Z");
    vi.setSystemTime(now);
    const { env, send } = makeCronGateEnv();

    dispatchBackgroundAlerts.mockResolvedValueOnce(
      new Date(now.getTime() + 90_000),
    );
    syncDeliveryLiveActivities.mockResolvedValueOnce({ nextWakeAt: null });

    await withCfEnv(env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "push_deliver",
      }),
    );

    expect(send).toHaveBeenCalledExactlyOnceWith(
      { version: 4, kind: "push_deliver" },
      { delaySeconds: 90 },
    );

    send.mockClear();
    dispatchBackgroundAlerts.mockResolvedValueOnce(
      new Date(now.getTime() + 120_000),
    );
    syncDeliveryLiveActivities.mockResolvedValueOnce({
      nextWakeAt: new Date(now.getTime() + 45_000),
    });

    await withCfEnv(env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "push_deliver",
      }),
    );

    expect(send).toHaveBeenCalledExactlyOnceWith(
      { version: 4, kind: "push_deliver" },
      { delaySeconds: 45 },
    );
  });

  it("checks acquireSlot.acquired and defers pre-deploy continuations instead of dropping them", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-06-15T20:00:00Z");
    vi.setSystemTime(now);
    const send = vi.fn(async () => {});
    const acquireSlot = vi.fn(async () => ({
      acquired: false as const,
      reason: "already_held" as const,
      activeCount: 1,
      earliestExpiryMs: now.getTime() + 25_000,
    }));
    const releaseSlot = vi.fn(async () => true);
    const env = fromPartial<Env>({
      CRON_GATE: {
        idFromName: () => fromPartial({}),
        get: () =>
          fromPartial({
            activeSlotCount: async () => 0,
            acquireSlot,
            releaseSlot,
          }),
      },
      BACKGROUND_QUEUE: fromPartial({ send }),
    });

    // Continuation without leaseToken meeting an older live lease is deferred, never dropped.
    await withCfEnv(env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "derived_target_sweep",
        target: "email.dataQuality",
        cursor: { afterId: "id-9", processed: 10 },
      }),
    );
    expect(sweepDerivedTargetPage).not.toHaveBeenCalled();
    expect(releaseSlot).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith(
      {
        version: 4,
        kind: "derived_target_sweep",
        target: "email.dataQuality",
        cursor: { afterId: "id-9", processed: 10 },
      },
      { delaySeconds: 25 },
    );

    // Fresh derived_quality losing the race on acquireSlot defers 60s without running pages.
    send.mockClear();
    await withCfEnv(env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "derived_quality",
      }),
    );
    expect(send).toHaveBeenCalledExactlyOnceWith(
      {
        version: 4,
        kind: "derived_quality",
        cursor: null,
      },
      { delaySeconds: 60 },
    );
  });
});
