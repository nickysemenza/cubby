import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, expect, it, vi } from "vite-plus/test";

import type { Database } from "~/server/db";
import { CRON_SCHEDULES } from "~/server/worker-identity";

import { runScheduledInvocation } from "./scheduled";

afterEach(() => {
  vi.useRealTimers();
});

const connectionString = "postgres://synthetic@127.0.0.1:1/synthetic";

it.each([
  { at: "2026-01-15T18:00:00Z", daytime: true },
  { at: "2026-01-15T10:00:00Z", daytime: false },
])(
  "retries committed funding releases on daytime ticks at $at",
  async ({ at, daytime }) => {
    const now = new Date(at);
    vi.useFakeTimers({ toFake: ["Date"], now });
    const db = fromPartial<Database>({});
    const withInvocationDb = vi.fn(
      (_url: string, work: () => Promise<number>) => work(),
    );
    const retryReleasedFundingDiscovery = vi.fn(async (_db: Database) => 0);
    const env = fromPartial<Env>({
      CF_VERSION_METADATA: { id: "synthetic" },
      CRON_GATE: {
        getByName: () => fromPartial({ tick: async () => ({ dueJobs: [] }) }),
      },
      HYPERDRIVE_BACKGROUND: { connectionString },
    });
    await runScheduledInvocation(
      { cron: CRON_SCHEDULES.mailCheck, scheduledTime: +now },
      env,
      {
        loadFundingDiscovery: async () => ({
          db,
          withInvocationDb,
          retryReleasedFundingDiscovery,
        }),
        refreshPricing: async () => undefined,
      },
    );
    const invocationCall = [connectionString, expect.any(Function)];
    const expectedInvocationCalls = daytime ? [invocationCall] : [];
    expect(withInvocationDb.mock.calls).toEqual(expectedInvocationCalls);
    const expectedRetryCalls = daytime ? [[db]] : [];
    expect(retryReleasedFundingDiscovery.mock.calls).toEqual(
      expectedRetryCalls,
    );
  },
);

it("gates funding discovery DB wakes and pricing refresh to once per daytime hour under */15 ticks and never wakes Neon overnight", async () => {
  expect(CRON_SCHEDULES.mailCheck).toBe("*/15 * * * *");
  const db = fromPartial<Database>({});
  const withInvocationDb = vi.fn((_url: string, work: () => Promise<number>) =>
    work(),
  );
  const retryReleasedFundingDiscovery = vi.fn(async (_db: Database) => 0);
  const refreshPricing = vi.fn(async () => undefined);
  const sent: unknown[] = [];

  const runTick = async (
    atIso: string,
    hourlyDue: boolean,
    dueJobs: string[],
  ) => {
    const now = new Date(atIso);
    vi.useFakeTimers({ toFake: ["Date"], now });
    const env = fromPartial<Env>({
      CF_VERSION_METADATA: { id: "synthetic" },
      CRON_GATE: {
        getByName: () =>
          fromPartial({
            tick: async () => ({ skipped: null, dueJobs, hourlyDue }),
          }),
      },
      BACKGROUND_QUEUE: {
        sendBatch: async (batch: Iterable<{ body: unknown }>) => {
          for (const { body } of batch) sent.push(body);
        },
      },
      HYPERDRIVE_BACKGROUND: { connectionString },
    });
    await runScheduledInvocation(
      { cron: CRON_SCHEDULES.mailCheck, scheduledTime: +now },
      env,
      {
        loadFundingDiscovery: async () => ({
          db,
          withInvocationDb,
          retryReleasedFundingDiscovery,
        }),
        refreshPricing,
      },
    );
    vi.useRealTimers();
  };

  // Top-of-hour daytime tick (10:00 PT = 18:00 UTC): hourly funding & pricing run.
  await runTick("2026-01-15T18:00:00Z", true, ["orphan-run-reconcile"]);
  expect(withInvocationDb).toHaveBeenCalledTimes(1);
  expect(retryReleasedFundingDiscovery).toHaveBeenCalledTimes(1);
  expect(refreshPricing).toHaveBeenCalledTimes(1);

  // :15, :30, :45 daytime ticks: only orphan-run-reconcile is enqueued; NO Neon funding wake or pricing refresh.
  await runTick("2026-01-15T18:15:00Z", false, ["orphan-run-reconcile"]);
  await runTick("2026-01-15T18:30:00Z", false, ["orphan-run-reconcile"]);
  await runTick("2026-01-15T18:45:00Z", false, ["orphan-run-reconcile"]);
  expect(withInvocationDb).toHaveBeenCalledTimes(1);
  expect(retryReleasedFundingDiscovery).toHaveBeenCalledTimes(1);
  expect(refreshPricing).toHaveBeenCalledTimes(1);
  expect(sent).toHaveLength(4);
  expect(
    sent.every(
      (msg) =>
        typeof msg === "object" &&
        msg !== null &&
        "jobKey" in msg &&
        msg.jobKey === "orphan-run-reconcile",
    ),
  ).toBe(true);

  // Overnight quiet hours tick (02:15 PT = 10:15 UTC): zero Neon wakes, zero pricing refreshes, zero enqueues.
  await runTick("2026-01-15T10:15:00Z", true, ["orphan-run-reconcile"]);
  expect(withInvocationDb).toHaveBeenCalledTimes(1);
  expect(retryReleasedFundingDiscovery).toHaveBeenCalledTimes(1);
  expect(refreshPricing).toHaveBeenCalledTimes(1);
  expect(sent).toHaveLength(4);
});
