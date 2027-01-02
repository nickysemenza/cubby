import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it, vi } from "vite-plus/test";

import { withCfEnv } from "~/server/cf-env";
import { mockWhereDatabase } from "~/server/testing/mock-db";
import type { BackgroundJobMessage } from "~/server/worker/background-jobs";

import type { DirectPageResult } from "./direct-page";
import { executeBackgroundJobV4 } from "./dispatch-v4";

const { rebuildSnapshotPage } = vi.hoisted(() => ({
  rebuildSnapshotPage: vi.fn<() => Promise<DirectPageResult>>(),
}));

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- Exercise the dispatcher's queue handoff with a bounded unfinished page.
vi.mock("~/server/generic/derived/service/rebuild", () => ({
  rebuildSnapshotPage,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- The page stub needs no domain compute graph.
vi.mock("~/server/workflows/derived-computes", () => ({ derivedComputes: {} }));

it("releases the sweep slot and rejects delivery when the continuation has no producer", async () => {
  const cursor = { pages: 2 };
  rebuildSnapshotPage.mockResolvedValue({ cursor, done: false });
  const acquireSlot = vi.fn(
    async (_pool: string, _holderId: string, _leaseToken: string) => ({
      acquired: true as const,
      activeCount: 1,
      expiresAtMs: Date.now() + 60_000,
    }),
  );
  const releaseSlot = vi.fn(
    async (_pool: string, _holderId: string, _leaseToken: string) => true,
  );
  const gate = fromPartial<Env["CRON_GATE"]>({
    idFromName: () => fromPartial({}),
    get: () =>
      fromPartial({
        acquireSlot,
        releaseSlot,
      }),
  });
  const message: BackgroundJobMessage = {
    version: 4,
    kind: "derived_snapshot",
    reason: "manual",
    cursor,
  };
  const deliver = (env: Env, body: BackgroundJobMessage = message) =>
    withCfEnv(env, () => executeBackgroundJobV4(mockWhereDatabase(), body));

  await expect(deliver(fromPartial<Env>({ CRON_GATE: gate }))).rejects.toThrow(
    /Could not enqueue .* continuation/,
  );
  expect(releaseSlot).toHaveBeenCalledOnce();
  expect(releaseSlot.mock.calls[0]?.[2]).toBe(acquireSlot.mock.calls[0]?.[2]);

  const send = vi.fn(async () => {});
  await deliver(
    fromPartial<Env>({ CRON_GATE: gate, BACKGROUND_QUEUE: { send } }),
  );
  const mintedToken = acquireSlot.mock.calls[1]?.[2];
  expect(typeof mintedToken).toBe("string");
  expect(send).toHaveBeenCalledExactlyOnceWith(
    { ...message, leaseToken: mintedToken },
    undefined,
  );
  expect(releaseSlot).toHaveBeenCalledOnce();

  // Delivering the continuation renews and releases the exact same chain token.
  rebuildSnapshotPage.mockResolvedValueOnce({ cursor: null, done: true });
  await deliver(
    fromPartial<Env>({ CRON_GATE: gate, BACKGROUND_QUEUE: { send } }),
    { ...message, leaseToken: mintedToken },
  );
  expect(acquireSlot.mock.calls[2]?.[2]).toBe(mintedToken);
  expect(releaseSlot).toHaveBeenCalledTimes(2);
  expect(releaseSlot.mock.calls[1]?.[2]).toBe(mintedToken);
});
