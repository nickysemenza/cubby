import { fromPartial } from "@total-typescript/shoehorn";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, expect, it, vi } from "vitest";

import { quietHoursEnd } from "~/lib/household-date";
import { setCfEnv } from "~/server/cf-env";
import { CRON_SCHEDULES } from "~/server/worker-identity";

import { handleScheduledInvocation } from "./scheduled";

withTestDb();

afterEach(() => {
  setCfEnv(undefined);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const cronGateEnv = (
  tick: (scheduledTimeMs: number) => Promise<unknown>,
  sent: unknown[] = [],
) =>
  fromPartial<Env>({
    CF_VERSION_METADATA: { id: "synthetic" },
    CRON_GATE: { getByName: () => fromPartial({ tick }) },
    BACKGROUND_QUEUE: {
      send: async (body: unknown) => {
        sent.push(body);
      },
      sendBatch: async (batch: Iterable<{ body: unknown }>) => {
        for (const { body } of batch) sent.push(body);
      },
    },
  });

it("keeps idle nights database-free and reaches local 07:00 across both DST changes", async () => {
  for (const [instant, morning] of [
    ["2026-03-08T07:00:00Z", "2026-03-08T14:00:00.000Z"],
    ["2026-11-01T06:00:00Z", "2026-11-01T15:00:00.000Z"],
  ]) {
    const at = new Date(instant!);
    vi.useFakeTimers({ toFake: ["Date"], now: at });
    expect(quietHoursEnd(at)?.toISOString()).toBe(morning);
    const tick = vi.fn(async () => ({ dueJobs: [] }));
    await handleScheduledInvocation(
      { scheduledTime: +at, cron: CRON_SCHEDULES.mailCheck },
      cronGateEnv(tick),
    );
    expect(tick).not.toHaveBeenCalled();
    vi.useRealTimers();
  }
});

it("delegates daytime cron ticks to CronGateDO and enqueues each due job once", async () => {
  const daytime = new Date("2026-01-15T18:00:00Z");
  vi.stubGlobal(Symbol.for("cubby.test.admission-clock-offset"), 0);
  vi.useFakeTimers({ toFake: ["Date"], now: daytime });
  const tick = vi.fn(async () => ({
    dueJobs: ["shop-sync", "mailbox-discovery"],
  }));
  const sent: unknown[] = [];
  await handleScheduledInvocation(
    { scheduledTime: +daytime, cron: CRON_SCHEDULES.mailCheck },
    cronGateEnv(tick, sent),
  );
  expect(tick).toHaveBeenCalledWith(+daytime);
  expect(sent).toEqual([
    expect.objectContaining({ kind: "scheduled_job", jobKey: "shop-sync" }),
    expect.objectContaining({
      kind: "scheduled_job",
      jobKey: "mailbox-discovery",
    }),
  ]);
});
