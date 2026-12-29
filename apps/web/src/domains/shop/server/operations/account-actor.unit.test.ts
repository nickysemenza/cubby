import { expect, it, vi } from "vite-plus/test";

import type { ShopOrders, ShopRead } from "../policy/read";
import {
  ALARM_FETCH_PACE_MS,
  PREFETCH_WAKE_RETRY_MS,
} from "../repo/account-store";
import { ShopAccountActor, type ShopAccountHost } from "./account-actor";

const now = Date.parse("2026-09-01T19:00:00Z");
const pending = {
  runId: "synthetic-run",
  generation: 1,
  mode: "incremental" as const,
  request: { query: "original" },
  readyAt: now,
};

function actorFixture() {
  const kv = new Map<string, unknown>();
  const store = {
    getKv: (key: string) => kv.get(key),
    setKv: (key: string, value: unknown) => kv.set(key, value),
    deleteKv: (key: string) => kv.delete(key),
    listKv: (prefix: string) =>
      [...kv].flatMap(([key, value]) =>
        key.startsWith(prefix) ? [{ key, value }] : [],
      ),
    transaction: <T>(fn: () => T) => fn(),
    retryAfterMs: () => 0,
  } as unknown as ShopAccountHost["store"];
  const enqueue = vi.fn(async () => false);
  const actor = new ShopAccountActor({
    store,
    enqueue,
    rearmAlarm: async () => {},
    publishGateChange: async () => {},
    recordFetch: async () => {},
  });
  actor.shop.schedulePendingFetch(pending);
  return { actor, enqueue };
}

it.each(["cancel", "replace"] as const)(
  "leaves a %s alone when an in-flight page hits a rate limit",
  async (change) => {
    const { actor, enqueue } = actorFixture();
    const started = Promise.withResolvers<void>();
    const fetch = Promise.withResolvers<ShopRead<ShopOrders>>();
    vi.spyOn(actor, "searchOrders").mockImplementation(() => {
      started.resolve();
      return fetch.promise;
    });
    const work = actor.onAlarm(now);
    await started.promise;
    const replacement = { ...pending, request: { query: "replacement" } };
    actor.shop.cancelFetch(pending.runId, pending.generation);
    if (change === "replace") actor.shop.schedulePendingFetch(replacement);
    fetch.resolve({
      ok: false,
      code: "shop_rate_limited",
      source: "local_gate",
      retryAfterMs: 1000,
    });
    await work;
    expect(actor.shop.listPendingFetches()).toEqual(
      change === "replace" ? [replacement] : [],
    );
    expect(enqueue).not.toHaveBeenCalled();
  },
);

it("keeps a same-generation replacement when the old page throws", async () => {
  const { actor, enqueue } = actorFixture();
  const replacement = { ...pending, request: { query: "replacement" } };
  vi.spyOn(actor, "searchOrders").mockImplementation(async () => {
    actor.shop.schedulePendingFetch(replacement);
    throw new Error("synthetic failed fetch");
  });
  await actor.onAlarm(now);
  expect(actor.shop.listPendingFetches()).toEqual([replacement]);
  expect(enqueue).not.toHaveBeenCalled();
});

it("retains a paced fetch when both the read and the Run wake fail", async () => {
  const { actor, enqueue } = actorFixture();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    vi.spyOn(actor, "searchOrders").mockRejectedValue(
      new Error("synthetic failed fetch"),
    );
    await actor.onAlarm(now);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(actor.alarmCandidates(now)).toEqual([now + ALARM_FETCH_PACE_MS]);
  } finally {
    clock.mockRestore();
  }
});

it("schedules another paced retry after a failed wake enqueue", async () => {
  const { actor, enqueue } = actorFixture();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    vi.spyOn(actor, "searchOrders").mockResolvedValue({ ok: true, data: {} });
    enqueue.mockResolvedValueOnce(true);
    await actor.onAlarm(now);
    const retryAt = now + PREFETCH_WAKE_RETRY_MS;
    await actor.onAlarm(retryAt);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(actor.alarmCandidates(retryAt)).toEqual([
      retryAt + PREFETCH_WAKE_RETRY_MS,
    ]);
  } finally {
    clock.mockRestore();
  }
});
