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
      false,
      undefined,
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
