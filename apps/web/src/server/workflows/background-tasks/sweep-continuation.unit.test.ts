import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it, vi } from "vite-plus/test";

import { withCfEnv } from "~/server/cf-env";
import { mockWhereDatabase } from "~/server/testing/mock-db";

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
  const releaseSlot = vi.fn(async () => true);
  const gate = fromPartial<Env["CRON_GATE"]>({
    idFromName: () => fromPartial({}),
    get: () =>
      fromPartial({
        acquireSlot: async () => ({
          acquired: true as const,
          activeCount: 1,
          expiresAtMs: Date.now() + 60_000,
        }),
        releaseSlot,
      }),
  });
  const message = {
    version: 4,
    kind: "derived_snapshot",
    reason: "manual",
    cursor,
  } as const;
  const deliver = (env: Env) =>
    withCfEnv(env, () => executeBackgroundJobV4(mockWhereDatabase(), message));

  await expect(deliver(fromPartial<Env>({ CRON_GATE: gate }))).rejects.toThrow(
    /Could not enqueue .* continuation/,
  );
  expect(releaseSlot).toHaveBeenCalledOnce();

  const send = vi.fn(async () => {});
  await deliver(
    fromPartial<Env>({ CRON_GATE: gate, BACKGROUND_QUEUE: { send } }),
  );
  expect(send).toHaveBeenCalledExactlyOnceWith(message, undefined);
  expect(releaseSlot).toHaveBeenCalledOnce();
});
